import libheifFactory from "libheif-js/libheif-wasm/libheif.js";
import { isDisplayP3, isProfile, mainColourBox } from "../image/heic-colours";
import type { RgbaImage } from "./codec-types";
import { moduleLoader } from "./embedded-modules";
import { DISPLAY_P3, convertToSrgb, readProfile, type RgbProfile } from "./icc";
import { divideByAlpha } from "./premultiplied";

// The parts of libheif-js used here; its own types don't cover the
// JavaScript wrapper classes.
interface HeifImageHandle {
  handle: unknown;
  get_width(): number;
  get_height(): number;
  is_primary(): boolean;
  is_premultiplied_alpha(): boolean;
  free(): void;
}

interface DecodedChannel {
  id: number;
  data: Uint8Array;
  width: number;
  height: number;
  stride: number;
}

// Emscripten keeps the address of a C++ object here.
interface DecodedHandle {
  $$: { ptr: number };
}

interface HeifModule {
  HeifDecoder: new () => { decoder: unknown; decode(data: Uint8Array): HeifImageHandle[] };
  heif_js_decode_image2(
    handle: unknown,
    colorspace: unknown,
    chroma: unknown
  ): Promise<{ code?: number; channels: DecodedChannel[]; image: DecodedHandle } | null>;
  // Copies out up to `max` warnings from number `first` on; with a max of 0
  // it returns how many there are.
  _heif_image_get_decoding_warnings(image: number, first: number, out: number, max: number): number;
  heif_image_release(image: DecodedHandle): void;
  heif_context_free(context: unknown): void;
  heif_colorspace: { heif_colorspace_RGB: unknown };
  heif_chroma: { heif_chroma_interleaved_RGBA: unknown };
  heif_channel: { heif_channel_interleaved: number };
}

async function loadLibheif(): Promise<HeifModule> {
  const instantiateWasm = await moduleLoader("heic");
  return await new Promise<HeifModule>((resolve, reject) => {
    // Emscripten fills in and returns this same object.
    const options = {
      instantiateWasm,
      onRuntimeInitialized: () => resolve(options as unknown as HeifModule),
      onAbort: reject,
    };
    libheifFactory(options);
  });
}

export async function decodeHeic(data: Uint8Array): Promise<RgbaImage> {
  const profile = heifProfile(data);
  const heif = await loadLibheif();
  const decoder = new heif.HeifDecoder();
  const images = decoder.decode(data);
  try {
    const primary = images.find((image) => image.is_primary()) ?? images[0];
    if (!primary) throw new Error("HEIC decoding failed");

    // libheif applies the rotation and mirroring stored in the file.
    const decoded = await heif.heif_js_decode_image2(
      primary.handle,
      heif.heif_colorspace.heif_colorspace_RGB,
      heif.heif_chroma.heif_chroma_interleaved_RGBA
    );
    if (!decoded || decoded.code) throw new Error("HEIC decoding failed");
    try {
      // Tiles that can't be read are left out with only a warning.
      if (heif._heif_image_get_decoding_warnings(decoded.image.$$.ptr, 0, 0, 0) !== 0) {
        throw new Error("HEIC decoding failed: damaged file");
      }
      const channel = decoded.channels.find(
        (candidate) => candidate.id === heif.heif_channel.heif_channel_interleaved
      );
      if (!channel) throw new Error("HEIC decoding failed");
      const { width, height } = channel;
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let row = 0; row < height; row++) {
        const start = row * channel.stride;
        pixels.set(channel.data.subarray(start, start + width * 4), row * width * 4);
      }
      if (primary.is_premultiplied_alpha()) divideByAlpha(pixels, 255);
      if (profile) convertToSrgb(pixels, profile);
      return { data: pixels, width, height };
    } finally {
      heif.heif_image_release(decoded.image);
    }
  } finally {
    for (const image of images) image.free();
    if (decoder.decoder) heif.heif_context_free(decoder.decoder);
  }
}

// iPhone photos carry a Display P3 profile; other files may name the colour
// space by numbers. null means sRGB, or a space close to it.
export function heifProfile(data: Uint8Array): RgbProfile | null {
  const box = mainColourBox(data);
  if (!box) return null;
  if (isProfile(box)) return readProfile(box.content, true);
  return isDisplayP3(box) ? DISPLAY_P3 : null;
}
