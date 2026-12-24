// Unpack TIFF strips and tiles, up to the size a block must have. The result
// is shorter if the data ends early. UTIF's own versions loop forever on
// damaged LZW and leave out Deflate blocks longer than expected.
import { inflateSync } from "fflate";
import { tiffError } from "./tiff-error";

const CLEAR = 256;
const END = 257;
const FIRST_FREE = 258;
const MAX_CODES = 4096;

export function unpackLzw(data: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let length = 0;
  // Each code stands for a run already written out: where it starts, and how
  // long it is.
  const starts = new Uint32Array(MAX_CODES);
  const lengths = new Uint32Array(MAX_CODES);
  let nextCode = FIRST_FREE;
  let width = 9;
  let previous: { start: number; length: number } | null = null;
  let buffer = 0;
  let buffered = 0;

  for (let position = 0; length < size; ) {
    while (buffered < width && position < data.length) {
      buffer = ((buffer << 8) | (data[position++] ?? 0)) & 0xffffff;
      buffered += 8;
    }
    if (buffered < width) break;
    buffered -= width;
    const code = (buffer >>> buffered) & ((1 << width) - 1);

    if (code === END) break;
    if (code === CLEAR) {
      nextCode = FIRST_FREE;
      width = 9;
      previous = null;
      continue;
    }

    // A new code is the previous run plus the byte after it, which is the
    // first byte of this run.
    if (previous && nextCode < MAX_CODES) {
      starts[nextCode] = previous.start;
      lengths[nextCode] = previous.length + 1;
      nextCode++;
    }
    const start = length;
    if (code < CLEAR) {
      out[length++] = code;
    } else {
      if (code >= nextCode) throw tiffError();
      const from = starts[code] ?? 0;
      const count = Math.min(lengths[code] ?? 0, size - length);
      // Byte by byte: the run may overlap what is being written.
      for (let index = 0; index < count; index++) out[length++] = out[from + index] ?? 0;
    }
    previous = { start, length: length - start };
    // TIFF widens codes one code early.
    if (nextCode + 1 >= 1 << width && width < 12) width++;
  }
  return out.subarray(0, length);
}

export function unpackPackBits(data: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let length = 0;
  for (let position = 0; position < data.length && length < size; ) {
    const control = data[position++] ?? 0;
    if (control < 128) {
      const run = data.subarray(position, position + Math.min(control + 1, size - length));
      out.set(run, length);
      length += run.length;
      position += control + 1;
    } else if (control > 128 && position < data.length) {
      const end = Math.min(size, length + 257 - control);
      out.fill(data[position++] ?? 0, length, end);
      length = end;
    }
  }
  return out.subarray(0, length);
}

export function unpackDeflate(data: Uint8Array, size: number): Uint8Array {
  // Without the zlib header; the checksum at the end is ignored.
  return inflateSync(data.subarray(2), { out: new Uint8Array(size) });
}
