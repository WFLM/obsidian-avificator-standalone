// Tells files that are cut off, as after a failed download. Some systems draw
// what is left of them and report no error, and the rest would be blank.
import { childBoxes } from "./boxes";
import { textAt, uintAt, viewOf } from "./bytes";
import { firstPngChunk, gifImages } from "./chunks";
import { SHORT, allEntriesAt, mainDirectory, startsWithTiffHeader } from "./exif";
import type { ConvertibleFormat } from "./formats";

// JPEG goes on until its end marker. Thumbnails have one too, so segments are
// skipped by their length.
function isJpegComplete(data: Uint8Array): boolean {
  for (let offset = 2; offset + 1 < data.length; ) {
    const marker = data[offset + 1] ?? 0;
    // Pixel data has no markers but the restart ones; an FF in it is followed by 0.
    if (data[offset] !== 0xff || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset++;
      continue;
    }
    if (marker === 0xd9) return true;
    if (marker === 0xff) offset++;
    else offset += 2 + uintAt(data, offset + 2, 2);
  }
  return false;
}

function isWebpComplete(data: Uint8Array): boolean {
  return data.length >= 12 && 8 + viewOf(data).getUint32(4, true) <= data.length;
}

function isHeicComplete(data: Uint8Array): boolean {
  let end = 0;
  for (const box of childBoxes(data, 0, data.length)) end = box.end;
  // What follows the last whole box: the start of a box that is cut off, or
  // something a camera added.
  return !["meta", "mdat"].includes(textAt(data, end + 4, 4));
}

// The main image is stored in strips or tiles, anywhere in the file.
function isTiffComplete(data: Uint8Array): boolean {
  // Such as BigTIFF, or not a TIFF at all.
  if (!startsWithTiffHeader(data)) return true;
  const directory = mainDirectory(data);
  if (directory === null) return false;
  const view = viewOf(data);
  const little = data[0] === 0x49;
  if (directory + 2 + view.getUint16(directory, little) * 12 > data.length) return false;
  const entries = [...allEntriesAt(data, directory)];
  // null if they aren't in the file.
  const valuesOf = (tag: number): number[] | null => {
    const values: number[] = [];
    const entry = entries.find((each) => each.tag === tag);
    if (!entry) return values;
    const { type, start, size } = entry;
    if (start + size > data.length) return null;
    for (let offset = start; offset < start + size; offset += type === SHORT ? 2 : 4) {
      values.push(type === SHORT ? view.getUint16(offset, little) : view.getUint32(offset, little));
    }
    return values;
  };
  // Without these tags the file doesn't tell, and the decoder has to.
  const areInFile = (offsetsTag: number, lengthsTag: number): boolean => {
    const lengths = valuesOf(lengthsTag);
    const offsets = valuesOf(offsetsTag);
    return (
      lengths !== null &&
      offsets !== null &&
      offsets.every((offset, index) => offset + (lengths[index] ?? 1) <= data.length)
    );
  };
  return areInFile(273, 279) && areInFile(324, 325);
}

function isBmpComplete(data: Uint8Array): boolean {
  const FIRST_VERSION = 12;
  // How the pixels are stored: as they are, or also with masks for the colours.
  const PLAIN = [0, 3, 6];
  // Not a BMP at all.
  if (textAt(data, 0, 2) !== "BM") return true;
  if (data.length < 26) return false;
  const view = viewOf(data);
  const start = view.getUint32(10, true);
  const isFirstVersion = view.getUint32(14, true) === FIRST_VERSION;
  if (!isFirstVersion && data.length < 38) return false;
  if (!isFirstVersion && !PLAIN.includes(view.getUint32(30, true))) {
    // 0 if the program that wrote it didn't say.
    return start + view.getUint32(34, true) <= data.length;
  }
  const [width, height, bits] = isFirstVersion
    ? [view.getUint16(18, true), view.getUint16(20, true), view.getUint16(24, true)]
    : [view.getInt32(18, true), Math.abs(view.getInt32(22, true)), view.getUint16(28, true)];
  // Rows are filled up to 4 bytes, but some programs leave that out in the last one.
  const row = Math.ceil((width * bits) / 32) * 4;
  return start + row * (height - 1) + Math.ceil((width * bits) / 8) <= data.length;
}

function isJxlComplete(data: Uint8Array): boolean | null {
  // Only the pixel data, without boxes.
  if (data[0] === 0xff) return null;
  for (const { type, start, end } of childBoxes(data, 0, data.length)) {
    const isWhole = type === "jxlc";
    // The first bit of a part's number marks the last one.
    const isLastPart = type === "jxlp" && ((data[start] ?? 0) & 0x80) !== 0;
    if (!isWhole && !isLastPart) continue;
    // A box that goes on until the end of the file has no length.
    return end === data.length && uintAt(data, start - 8, 4) === 0 ? null : true;
  }
  return false;
}

// null if the file doesn't say where it ends.
export function isComplete(data: Uint8Array, format: ConvertibleFormat): boolean | null {
  switch (format) {
    case "PNG":
      return firstPngChunk(data, ["IEND"]) !== null;
    case "JPEG":
      return isJpegComplete(data);
    case "WEBP":
      return isWebpComplete(data);
    case "HEIC":
      return isHeicComplete(data);
    case "GIF":
      return [...gifImages(data)][0] ?? false;
    case "TIFF":
      return isTiffComplete(data);
    case "JXL":
      return isJxlComplete(data);
    case "BMP":
      return isBmpComplete(data);
  }
}
