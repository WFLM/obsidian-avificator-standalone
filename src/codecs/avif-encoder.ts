/// <reference path="../../node_modules/@jsquash/avif/emscripten-types.d.ts" />
import avifEncoderFactory from "@jsquash/avif/codec/enc/avif_enc.js";
import { defaultOptions } from "@jsquash/avif/meta.js";
import { colourBoxes } from "../image/boxes";
import type { AvifOptions, RgbaImage } from "./codec-types";
import { moduleLoader } from "./embedded-modules";

// About what the encoder needs for an image, as measured, with some to spare.
function memoryFor({ width, height }: RgbaImage, speed: number): number {
  return 20_000_000 + width * height * (speed < 6 ? 50 : 34);
}

// The encoder leaves the colour space unspecified, and some viewers then
// guess. Primaries 1 and transfer 13 are sRGB, as ImageMagick writes.
function tagAsSrgb(avif: Uint8Array): void {
  for (const { kind, content } of colourBoxes(avif)) {
    if (kind === "nclx" && content.length >= 4) content.set([0, 1, 0, 13]);
  }
}

export async function encodeAvif(image: RgbaImage, options: AvifOptions): Promise<Uint8Array> {
  // The single-threaded build: the multithreaded one needs SharedArrayBuffer,
  // which Obsidian pages don't have.
  const encoder = await avifEncoderFactory({
    noInitialRun: true,
    instantiateWasm: await moduleLoader("avif", memoryFor(image, options.speed)),
  });
  const output = encoder.encode(
    new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength),
    image.width,
    image.height,
    {
      ...defaultOptions,
      quality: options.quality,
      speed: options.speed,
      // 4:2:0, as ImageMagick writes by default.
      subsample: 1,
      bitDepth: 8,
    }
  );
  if (!output) {
    // It ran out of memory, or a side is over 65,536 pixels.
    throw new Error(
      `can't encode ${image.width}×${image.height} pixels; a size limit in the settings may help`
    );
  }
  tagAsSrgb(output);
  return output;
}
