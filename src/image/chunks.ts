// Walks the chunks of PNG and WEBP files, the segments of JPEG files, and the
// blocks of GIF files.
import type { Box } from "./boxes";
import { textAt, uintAt, viewOf } from "./bytes";

// Each chunk is its length, its type, the data, and a checksum.
export function* pngChunks(data: Uint8Array): Generator<Box> {
  const view = viewOf(data);
  for (let offset = 8; offset + 12 <= data.length; ) {
    const start = offset + 8;
    const end = start + view.getUint32(offset);
    yield { type: textAt(data, offset + 4, 4), start, end };
    offset = end + 4;
  }
}

// The type of the first PNG chunk that has one of these.
export function firstPngChunk(data: Uint8Array, types: string[]): string | null {
  for (const { type } of pngChunks(data)) {
    if (types.includes(type)) return type;
  }
  return null;
}

// Each chunk is its type, its length, and the data, with a byte added if the
// length is odd.
export function* webpChunks(data: Uint8Array): Generator<Box> {
  const view = viewOf(data);
  for (let offset = 12; offset + 8 <= data.length; ) {
    const start = offset + 8;
    const end = start + view.getUint32(offset + 4, true);
    yield { type: textAt(data, offset, 4), start, end };
    offset = end + ((end - start) % 2);
  }
}

export interface Segment {
  marker: number;
  // The content, without the marker and the length.
  start: number;
  end: number;
}

// Those before the pixel data.
export function* jpegSegments(data: Uint8Array): Generator<Segment> {
  const START_OF_PIXELS = 0xda;
  const END = 0xd9;
  for (let offset = 2; offset + 4 <= data.length; ) {
    const marker = data[offset + 1] ?? 0;
    // There may be fill bytes; others don't belong here, but every program
    // skips them.
    if (data[offset] !== 0xff || marker === 0xff || marker === 0) {
      offset++;
      continue;
    }
    if (marker === START_OF_PIXELS || marker === END) return;
    const end = offset + 2 + Math.max(2, uintAt(data, offset + 2, 2));
    yield { marker, start: offset + 4, end };
    offset = end;
  }
}

// Whether each of the images is whole.
export function* gifImages(data: Uint8Array): Generator<boolean> {
  const IMAGE = 0x2c;
  const EXTENSION = 0x21;
  // The size of the colour table that the flags announce.
  const colourTable = (flags = 0): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);

  let offset = 13 + colourTable(data[10]);
  while (offset < data.length) {
    const block = data[offset];
    if (block === IMAGE) offset += 11 + colourTable(data[offset + 9]);
    else if (block === EXTENSION) offset += 2;
    else return;
    // Data comes in parts, each after its length; an empty one ends it.
    while (data[offset]) offset += 1 + (data[offset] ?? 0);
    offset++;
    if (block === IMAGE) yield offset <= data.length;
  }
}
