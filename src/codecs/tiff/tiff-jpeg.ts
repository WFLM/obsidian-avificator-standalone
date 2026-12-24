// JPEG inside TIFF. UTIF unpacks it, but shears a picture of another size,
// leaves the rest of a cut one blank, and guesses the colours.
import { tiffError } from "./tiff-error";

const START_OF_IMAGE = 0xd8;
const END_OF_IMAGE = 0xd9;
const START_OF_SCAN = 0xda;
// Baseline, extended, and progressive.
const FRAMES = [0xc0, 0xc1, 0xc2];

// Rejects a strip or tile that isn't a whole JPEG of this size. It may have
// more rows: the last strip is sometimes filled up.
export function checkJpeg(data: Uint8Array, width: number, rows: number, samples: number): void {
  const byte = (at: number) => data[at] ?? 0;
  const short = (at: number) => byte(at) * 256 + byte(at + 1);
  let framed = false;
  for (let at = 0; at + 1 < data.length; ) {
    if (byte(at) !== 0xff) throw tiffError();
    const marker = byte(at + 1);
    if (marker === 0xff) {
      at++;
      continue;
    }
    at += 2;
    if (marker === START_OF_IMAGE) continue;
    if (FRAMES.includes(marker)) {
      if (byte(at + 2) !== 8 || short(at + 3) < rows || short(at + 5) !== width || byte(at + 7) !== samples) {
        throw tiffError();
      }
      framed = true;
    }
    at += short(at);
    if (marker === START_OF_SCAN) {
      if (!framed) throw tiffError();
      // In image data, 0xff is always followed by something else.
      for (; at + 1 < data.length; at++) {
        if (byte(at) === 0xff && byte(at + 1) === END_OF_IMAGE) return;
      }
    }
  }
  throw tiffError();
}

// Adobe's marker, saying that the components are red, green, and blue.
const RGB_MARKER = [
  0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0,
];

// Adds the marker to the tables, which UTIF puts in front of every strip.
// Only the TIFF says that such a JPEG is RGB; decoders assume YCbCr.
export function markAsRgb(tables: Uint8Array | undefined): Uint8Array {
  const rest = tables ? tables.subarray(2) : [0xff, END_OF_IMAGE];
  return new Uint8Array([0xff, START_OF_IMAGE, ...RGB_MARKER, ...rest]);
}
