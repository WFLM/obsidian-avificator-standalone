/// <reference path="../../node_modules/@jsquash/jxl/emscripten-types.d.ts" />
import jxlDecoderFactory from "@jsquash/jxl/codec/dec/jxl_dec.js";
import type { RgbaImage } from "./codec-types";
import { moduleLoader } from "./embedded-modules";

// libjxl converts to 8-bit sRGB.
export async function decodeJxl(data: Uint8Array): Promise<RgbaImage> {
  const decoder = await jxlDecoderFactory({
    noInitialRun: true,
    instantiateWasm: await moduleLoader("jxl"),
  });
  const image = decoder.decode(data as BufferSource);
  if (!image) throw new Error("JPEG XL decoding failed");
  const { width, height } = image;
  return { data: image.data as Uint8ClampedArray<ArrayBuffer>, width, height };
}
