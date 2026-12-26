// Display P3 is for images with colours that sRGB doesn't have, such as iPhone
// photos.
export type ColourSpace = "srgb" | "display-p3";

// 8 bits per channel, alpha not multiplied in.
export interface RgbaImage {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  colourSpace: ColourSpace;
}

// Formats the system may not read, so the plugin carries its own decoders.
export type BuiltinFormat = "HEIC" | "TIFF" | "JXL";

export interface AvifOptions {
  quality: number;
  speed: number;
}
