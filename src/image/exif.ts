// EXIF has the structure of a TIFF file: directories of tagged values.
import { concat, textAt, uintAt, viewOf } from "./bytes";

const ORIENTATION = 274;
const COLOR_SPACE = 40961;
const INTEROPERABILITY_INDEX = 1;
const EXIF_DIRECTORY = 34665;
const GPS_DIRECTORY = 34853;
const INTEROPERABILITY_DIRECTORY = 40965;
const XMP_TAG = 700;

// The tags of a TIFF that describe the picture. The others are about how the
// file stores it.
const DESCRIPTIVE_TAGS = [
  270, // Description
  271, // Make
  272, // Model
  282, // Horizontal resolution
  283, // Vertical resolution
  296, // Unit of resolution
  305, // Software
  306, // Date and time
  315, // Artist
  316, // Host computer
  18246, // Rating
  33432, // Copyright
  40091, // Title, comment, author, keywords, and subject, as Windows writes them
  40092,
  40093,
  40094,
  40095,
  EXIF_DIRECTORY,
  GPS_DIRECTORY,
];

// The directories that a directory refers to.
const SUBDIRECTORIES: Record<number, number[]> = {
  [EXIF_DIRECTORY]: [INTEROPERABILITY_DIRECTORY],
  [GPS_DIRECTORY]: [],
  [INTEROPERABILITY_DIRECTORY]: [],
};

export const SHORT = 3;
export const LONG = 4;
// As LONG, for the offset of a directory. EXIF doesn't know it, but libtiff
// writes it into TIFF files.
const IFD = 13;
// The bytes a value of each type takes.
const TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

export interface Entry {
  tag: number;
  type: number;
  // Where the entry's 12 bytes are, and its value.
  offset: number;
  start: number;
  size: number;
}

function isLittleEndian(data: Uint8Array): boolean {
  return data[0] === 0x49;
}

// null if it isn't TIFF.
export function mainDirectory(data: Uint8Array): number | null {
  if (!startsWithTiffHeader(data) || data.length < 8) return null;
  const directory = viewOf(data).getUint32(4, isLittleEndian(data));
  return directory + 2 <= data.length ? directory : null;
}

// Leaves out entries whose value isn't in the file.
export function* entriesAt(data: Uint8Array, directory: number): Generator<Entry> {
  for (const entry of allEntriesAt(data, directory)) {
    if (entry.start + entry.size <= data.length) yield entry;
  }
}

export function* allEntriesAt(data: Uint8Array, directory: number): Generator<Entry> {
  if (directory + 2 > data.length) return;
  const view = viewOf(data);
  const little = isLittleEndian(data);
  const count = view.getUint16(directory, little);
  const end = Math.min(directory + 2 + count * 12, data.length - 11);
  for (let offset = directory + 2; offset < end; offset += 12) {
    const type = view.getUint16(offset + 2, little);
    const size = view.getUint32(offset + 4, little) * (TYPE_SIZES[type] ?? 0);
    const start = size <= 4 ? offset + 8 : view.getUint32(offset + 8, little);
    if (size === 0) continue;
    yield { tag: view.getUint16(offset, little), type, offset, start, size };
  }
}

// JPEG needs this prefix and one more byte, usually another zero; some programs
// write them into other formats too.
export const EXIF_PREFIX = "Exif\0";

export function startsWithTiffHeader(data: Uint8Array): boolean {
  return ["II*\0", "MM\0*"].includes(textAt(data, 0, 4));
}

// A copy of the block that is true for the AVIF, whose pixels are upright and
// in sRGB, and the orientation it had, from 1 (upright) to 8.
export function adjustExif(data: Uint8Array): { exif: Uint8Array; orientation: number } {
  const hasPrefix = textAt(data, 0, EXIF_PREFIX.length) === EXIF_PREFIX;
  const exif = data.slice(hasPrefix ? EXIF_PREFIX.length + 1 : 0);
  const directory = mainDirectory(exif);
  if (directory === null) throw new Error("The EXIF is damaged");
  const view = viewOf(exif);
  const little = isLittleEndian(exif);
  // The offset of the next directory, for the thumbnail, comes after this one.
  const next = directory + 2 + view.getUint16(directory, little) * 12;
  let hasNext = next + 4 <= exif.length;
  let orientation = 1;
  for (const { tag, type, start, size } of entriesAt(exif, directory)) {
    // Some programs leave it out, and a value is there instead.
    if (start < next + 4 && start + size > next) hasNext = false;
    if (tag === ORIENTATION && (type === SHORT || type === LONG)) {
      const value = type === SHORT ? view.getUint16(start, little) : view.getUint32(start, little);
      if (value >= 1 && value <= 8) orientation = value;
      if (type === SHORT) view.setUint16(start, 1, little);
      else view.setUint32(start, 1, little);
    } else if (tag === EXIF_DIRECTORY && type === LONG) {
      markAsSrgb(exif, view.getUint32(start, little));
    }
  }
  // The thumbnail isn't turned with the image.
  if (hasNext) view.setUint32(next, 0, little);
  return { exif, orientation };
}

// Some viewers go by this if an image has no colour profile.
function markAsSrgb(exif: Uint8Array, directory: number): void {
  const view = viewOf(exif);
  const little = isLittleEndian(exif);
  for (const { tag, type, start } of entriesAt(exif, directory)) {
    if (tag === COLOR_SPACE && type === SHORT) view.setUint16(start, 1, little);
    if (tag !== INTEROPERABILITY_DIRECTORY || type !== LONG) continue;
    for (const entry of entriesAt(exif, view.getUint32(start, little))) {
      // "R03" is for Adobe RGB, "R98" for sRGB.
      if (entry.tag === INTEROPERABILITY_INDEX && textAt(exif, entry.start, 4) === "R03\0") {
        exif.set([0x39, 0x38], entry.start + 1);
      }
    }
  }
}

// Copies a directory to be placed at the given offset, along with its values
// and the directories it refers to. limit is the most the whole block may take.
function copyDirectory(
  data: Uint8Array,
  directory: number,
  tags: number[] | null,
  subdirectories: number[],
  at: number,
  limit: number
): Uint8Array | null {
  const little = isLittleEndian(data);
  const entries = [...entriesAt(data, directory)].filter(
    ({ tag, type }) =>
      (tags?.includes(tag) ?? true) &&
      (!(tag in SUBDIRECTORIES) ||
        ((type === LONG || type === IFD) && subdirectories.includes(tag)))
  );
  // How many entries, the entries, and the offset of the next directory: none.
  const table = new Uint8Array(2 + entries.length * 12 + 4);
  const view = viewOf(table);
  view.setUint16(0, entries.length, little);
  const parts: Uint8Array[] = [table];
  let end = at + table.length;
  for (const [index, { tag, offset, start, size }] of entries.entries()) {
    const row = 2 + index * 12;
    table.set(data.subarray(offset, offset + 12), row);
    const children = SUBDIRECTORIES[tag];
    let value: Uint8Array | null = null;
    if (children) {
      const child = viewOf(data).getUint32(start, little);
      value = copyDirectory(data, child, null, children, end, limit);
      if (!value) return null;
      view.setUint16(row + 2, LONG, little);
    } else if (size > 4) {
      value = data.subarray(start, start + size);
    }
    if (!value) continue;
    view.setUint32(row + 8, end, little);
    // Values start at even offsets.
    parts.push(value, new Uint8Array(value.length % 2));
    end += value.length + (value.length % 2);
    if (end > limit) return null;
  }
  return concat(parts);
}

// The EXIF block and the XMP of a TIFF, whose own directory has the EXIF tags.
export function tiffMetadata(data: Uint8Array): { exif: Uint8Array | null; xmp: Uint8Array | null } {
  const directory = mainDirectory(data);
  if (directory === null) return { exif: null, xmp: null };
  const packet = [...entriesAt(data, directory)].find(({ tag }) => tag === XMP_TAG);
  const header = data.slice(0, 8);
  viewOf(header).setUint32(4, 8, isLittleEndian(data));
  // In a damaged file, many entries may share one value; copied each time, it
  // would fill the memory.
  const limit = data.length + 65_536;
  const main = [EXIF_DIRECTORY, GPS_DIRECTORY];
  const copy = copyDirectory(data, directory, DESCRIPTIVE_TAGS, main, 8, limit);
  return {
    exif: copy && uintAt(copy, 0, 2) > 0 ? concat([header, copy]) : null,
    xmp: packet ? data.subarray(packet.start, packet.start + packet.size) : null,
  };
}
