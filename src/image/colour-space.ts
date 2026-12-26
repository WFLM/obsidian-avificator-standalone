import type { ColourSpace } from "../codecs/codec-types";
import { colourSpaceFor, readProfile } from "../codecs/icc";
import { concat, startsWith } from "./bytes";
import { firstPngChunk, jpegContents, webpChunks } from "./chunks";
import { entriesAt, mainDirectory } from "./exif";
import type { ConvertibleFormat } from "./formats";
import { heifProfile } from "./heic-colours";
import { unpackZlib } from "./metadata";

const APP2 = 0xe2;
const JPEG_PROFILE = "ICC_PROFILE\0";
const TIFF_PROFILE = 34675;
// The numbers that ITU-T H.273 gives to colour primaries: BT.2020, XYZ, and two
// kinds of P3; the others are close to sRGB.
const WIDE_PRIMARIES = [9, 10, 11, 12];
const OTHER_PRIMARIES = [1, 4, 5, 6, 7, 8, 22];
const UNSPECIFIED = 2;

// The space in which to read an image from the system, which converts the
// colours itself. sRGB unless the file says that it has others.
export function colourSpaceOf(data: Uint8Array, format: ConvertibleFormat): ColourSpace {
  try {
    if (format === "HEIC") return colourSpaceFor(heifProfile(data));
    const named = format === "PNG" ? pngColourSpace(data) : null;
    if (named) return named;
    const profile = profileOf(data, format);
    return colourSpaceFor(profile && readProfile(profile, true));
  } catch {
    // A damaged profile, or one of a kind that only the system can use.
    return "srgb";
  }
}

// PNG may name the colours by numbers, which then count more than a profile. null
// if they are unspecified or have no meaning.
function pngColourSpace(data: Uint8Array): ColourSpace | null {
  const chunk = firstPngChunk(data, ["cICP", "IDAT"]);
  if (chunk?.type !== "cICP") return null;
  const [primaries = 0, transfer = 0] = data.subarray(chunk.start, chunk.start + 2);
  if (transfer === UNSPECIFIED) return null;
  if (WIDE_PRIMARIES.includes(primaries)) return "display-p3";
  return OTHER_PRIMARIES.includes(primaries) ? "srgb" : null;
}

function profileOf(data: Uint8Array, format: ConvertibleFormat): Uint8Array | null {
  switch (format) {
    case "JPEG":
      return jpegProfile(data);
    case "PNG":
      return pngProfile(data);
    case "WEBP":
      for (const { type, start, end } of webpChunks(data)) {
        if (type === "ICCP") return data.subarray(start, end);
      }
      return null;
    case "TIFF":
      for (const { tag, start, size } of entriesAt(data, mainDirectory(data) ?? data.length)) {
        if (tag === TIFF_PROFILE) return data.subarray(start, start + size);
      }
      return null;
    default:
      return null;
  }
}

// A long profile is in several segments, each with its number.
function jpegProfile(data: Uint8Array): Uint8Array | null {
  const parts = jpegContents(data, APP2)
    .filter((content) => startsWith(content, JPEG_PROFILE))
    .map((content) => content.subarray(JPEG_PROFILE.length))
    .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  // After the number: how many there are.
  return parts.length > 0 ? concat(parts.map((part) => part.subarray(2))) : null;
}

function pngProfile(data: Uint8Array): Uint8Array | null {
  const chunk = firstPngChunk(data, ["iCCP", "IDAT"]);
  if (chunk?.type !== "iCCP") return null;
  const content = data.subarray(chunk.start, chunk.end);
  // After its name, a zero byte, and the compression method.
  return unpackZlib(content.subarray(content.indexOf(0) + 2));
}
