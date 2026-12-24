import { textAt } from "./bytes";

export const IMAGE_FORMATS = [
  "PNG",
  "JPEG",
  "WEBP",
  "HEIC",
  "GIF",
  "BMP",
  "TIFF",
  "JXL",
  "AVIF",
] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];
export type ConvertibleFormat = Exclude<ImageFormat, "AVIF">;

export const FORMAT_EXTENSIONS: Record<ImageFormat, readonly string[]> = {
  PNG: ["png"],
  JPEG: ["jpg", "jpeg", "jfif"],
  WEBP: ["webp"],
  HEIC: ["heic", "heif"],
  GIF: ["gif"],
  BMP: ["bmp"],
  TIFF: ["tif", "tiff"],
  JXL: ["jxl"],
  AVIF: ["avif"],
};

// Converting AVIF to AVIF would only lose quality, so AVIF images are only
// renamed.
export function canConvert(format: ImageFormat): format is ConvertibleFormat {
  return format !== "AVIF";
}

export function formatForExtension(extension: string): ImageFormat | null {
  const lowerCased = extension.toLowerCase();
  return (
    IMAGE_FORMATS.find((format) => FORMAT_EXTENSIONS[format].includes(lowerCased)) ??
    null
  );
}

// What a file starts with, as text with one character per byte.
const SIGNATURES: [string, ImageFormat][] = [
  ["\x89PNG\r\n\x1a\n", "PNG"],
  ["\xff\xd8\xff", "JPEG"],
  ["GIF8", "GIF"],
  ["BM", "BMP"],
  ["II*\0", "TIFF"],
  ["MM\0*", "TIFF"],
  ["\xff\x0a", "JXL"],
  ["\0\0\0\x0cJXL \r\n\x87\n", "JXL"],
];

// The format by the content, since images from the web often have the
// extension of another one; null if it isn't known.
export function detectFormat(data: Uint8Array): ImageFormat | null {
  if (textAt(data, 0, 4) === "RIFF" && textAt(data, 8, 4) === "WEBP") return "WEBP";
  if (textAt(data, 4, 4) === "ftyp") {
    // The file's main brand, a version, and all brands it conforms to. The
    // general "mif1" and "msf1" go with both formats.
    const size = Math.min(data[3] ?? 0, 0xfc);
    const brands = [textAt(data, 8, 4), ...(textAt(data, 16, size - 16).match(/.{4}/gs) ?? [])];
    if (brands.some((brand) => /^he[iv]/.test(brand))) return "HEIC";
    if (brands.some((brand) => /^avi[fs]$/.test(brand))) return "AVIF";
    return brands.some((brand) => /^m[is]f1$/.test(brand)) ? "HEIC" : null;
  }
  const start = textAt(data, 0, 12);
  return SIGNATURES.find(([signature]) => start.startsWith(signature))?.[1] ?? null;
}
