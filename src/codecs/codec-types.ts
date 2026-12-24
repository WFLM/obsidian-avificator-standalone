// 8 bits per channel, sRGB, alpha not multiplied in.
export interface RgbaImage {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
}

// Formats the system may not read, so the plugin carries its own decoders.
export type BuiltinFormat = "HEIC" | "TIFF" | "JXL";

export interface AvifOptions {
  quality: number;
  speed: number;
}
