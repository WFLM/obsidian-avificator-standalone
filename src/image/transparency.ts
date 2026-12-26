import { findTopBox, hasAlphaImage } from "./boxes";
import { textAt } from "./bytes";
import { firstPngChunk } from "./chunks";
import type { ConvertibleFormat } from "./formats";

// Whether the file can't hold transparent pixels. If one comes out transparent
// all the same, the system has failed to draw it. False if in doubt.
export function isAlwaysOpaque(data: Uint8Array, format: ConvertibleFormat): boolean {
  switch (format) {
    case "JPEG":
      return true;
    case "PNG":
      return isOpaquePng(data);
    case "BMP":
      return isOpaqueBmp(data);
    case "WEBP":
      return isOpaqueWebp(data);
    case "HEIC":
      return findTopBox(data, "meta") !== null && !hasAlphaImage(data);
    default:
      return false;
  }
}

function isOpaquePng(data: Uint8Array): boolean {
  const colourType = data[25] ?? 0;
  // Grey and RGB with an alpha channel.
  if (colourType === 4 || colourType === 6) return false;
  return firstPngChunk(data, ["tRNS", "IDAT"])?.type === "IDAT";
}

function isOpaqueBmp(data: Uint8Array): boolean {
  const bitsPerPixel = data[28] ?? 0;
  // Compressed images may skip pixels.
  const isCompressed = data.subarray(30, 34).some((byte) => byte !== 0);
  return data.length >= 34 && bitsPerPixel <= 24 && !isCompressed;
}

function isOpaqueWebp(data: Uint8Array): boolean {
  const kind = textAt(data, 12, 4);
  // Lossy, or with a header that says there is no transparency or animation.
  return kind === "VP8 " || (kind === "VP8X" && ((data[20] ?? 0) & 0x12) === 0);
}
