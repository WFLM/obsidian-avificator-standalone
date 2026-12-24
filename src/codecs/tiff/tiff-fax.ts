// Unpacks black-and-white fax compression in TIFF: 2 (rows at whole bytes),
// 3 (Group 3), and 4 (Group 4). UTIF's version leaves rows blank, or fills
// the memory, when the data is damaged; this one fails.
import { tiffError } from "./tiff-error";

export interface FaxOptions {
  scheme: 2 | 3 | 4;
  // Group 3 only: some rows are coded by their difference from the row above.
  twoDimensional: boolean;
  // Bits are stored lowest first.
  reversedBits: boolean;
}

// Codes for runs of 0 to 63 pixels, then of 64, 128, and so on up to 1728.
const WHITE =
  "00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 " +
  "101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 " +
  "00000010 00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 " +
  "00101001 00101010 00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 " +
  "01010100 01010101 00100100 00100101 01011000 01011001 01011010 01011011 01001010 01001011 00110010 " +
  "00110011 00110100 " +
  "11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 " +
  "011010010 011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 " +
  "010011000 010011001 010011010 011000 010011011";
const BLACK =
  "0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 " +
  "000011000 0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 " +
  "00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 " +
  "000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 " +
  "000001101100 000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 " +
  "000001100100 000001100101 000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 " +
  "000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 000001100111 " +
  "0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 " +
  "0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 0000001110011 " +
  "0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 0000001010100 " +
  "0000001010101 0000001011010 0000001011011 0000001100100 0000001100101";
// Runs of 1792 to 2560, the same for both colours.
const LONG =
  "00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 " +
  "000000010111 000000011100 000000011101 000000011110 000000011111";

const PASS = 100;
const HORIZONTAL = 101;
const MODES: Record<string, number> = {
  "1": 0,
  "011": 1,
  "000011": 2,
  "0000011": 3,
  "010": -1,
  "000010": -2,
  "0000010": -3,
  "0001": PASS,
  "001": HORIZONTAL,
};

// Keys have a 1 in front of the code, so its length counts too.
type Codes = Map<number, number>;
const key = (code: string) => parseInt(`1${code}`, 2);

function runCodes(color: string): Codes {
  return new Map(
    `${color} ${LONG}`.split(" ").map((code, index) => [key(code), index < 64 ? index : (index - 63) * 64])
  );
}

const RUNS = [runCodes(WHITE), runCodes(BLACK)] as const;
const MODE_CODES: Codes = new Map(Object.entries(MODES).map(([code, mode]) => [key(code), mode]));
const LONGEST_CODE = 13;
// The end-of-line code is at least this many zeros and a one.
const EOL_ZEROS = 11;

class BitReader {
  private position = 0;
  private readonly end: number;

  constructor(
    private readonly data: Uint8Array,
    private readonly reversed: boolean
  ) {
    this.end = data.length * 8;
  }

  // Zero past the end, which no code starts with for long.
  private bitAt(position: number): number {
    const byte = this.data[position >> 3] ?? 0;
    const shift = position & 7;
    return (byte >> (this.reversed ? shift : 7 - shift)) & 1;
  }

  bit(): number {
    if (this.position >= this.end) throw tiffError();
    return this.bitAt(this.position++);
  }

  code(codes: Codes): number {
    let value = 1;
    for (let length = 0; length < LONGEST_CODE; length++) {
      value = (value << 1) | this.bit();
      const meaning = codes.get(value);
      if (meaning !== undefined) return meaning;
    }
    throw tiffError();
  }

  // Skips an end-of-line code, and zeros filled in before it, if one is next.
  skipEndOfLine(): boolean {
    let position = this.position;
    while (position < this.end && this.bitAt(position) === 0) position++;
    if (position - this.position < EOL_ZEROS || position >= this.end) return false;
    this.position = position + 1;
    return true;
  }

  alignToByte(): void {
    this.position = (this.position + 7) & ~7;
  }
}

// A row is the positions where its colour changes; it starts white, so
// changes at even indexes are to black.
type Row = number[];

function addChange(row: Row, position: number): void {
  // Two changes at one place cancel out.
  if (row.at(-1) === position) row.pop();
  else row.push(position);
}

// color: 0 for white, 1 for black.
function readRun(bits: BitReader, color: 0 | 1, left: number): number {
  let total = 0;
  for (;;) {
    const run = bits.code(RUNS[color]);
    total += run;
    if (total > left) throw tiffError();
    if (run < 64) return total;
  }
}

function readPlainRow(bits: BitReader, width: number): Row {
  const row: Row = [];
  let position = 0;
  for (let color: 0 | 1 = 0; position < width; color = color === 0 ? 1 : 0) {
    position += readRun(bits, color, width - position);
    addChange(row, position);
  }
  return row;
}

function readRowByDifference(bits: BitReader, width: number, above: Row): Row {
  const row: Row = [];
  // Before the first pixel, so that a change at 0 counts.
  let position = -1;
  let color: 0 | 1 = 0;
  let next = 0;
  while (position < width) {
    // The next change above, to the other colour than the current one.
    while (next > 0 && (above[next - 1] ?? 0) > position) next--;
    while (next < above.length && (above[next] ?? 0) <= position) next++;
    if (next % 2 !== color) next++;
    const change = above[next] ?? width;

    const mode = bits.code(MODE_CODES);
    if (mode === PASS) {
      position = above[next + 1] ?? width;
    } else if (mode === HORIZONTAL) {
      const start = Math.max(position, 0);
      const middle = start + readRun(bits, color, width - start);
      position = middle + readRun(bits, color === 0 ? 1 : 0, width - middle);
      addChange(row, middle);
      addChange(row, position);
    } else {
      const moved = change + mode;
      if (moved < Math.max(position, 0) || moved > width) throw tiffError();
      position = moved;
      addChange(row, position);
      color = color === 0 ? 1 : 0;
    }
  }
  return row;
}

function paint(row: Row, width: number, out: Uint8Array, offset: number): void {
  for (let index = 0; index < row.length; index += 2) {
    const end = Math.min(row[index + 1] ?? width, width);
    for (let x = row[index] ?? 0; x < end; ) {
      if ((x & 7) === 0 && x + 8 <= end) {
        out[offset + (x >> 3)] = 0xff;
        x += 8;
      } else {
        out[offset + (x >> 3)] = (out[offset + (x >> 3)] ?? 0) | (0x80 >> (x & 7));
        x++;
      }
    }
  }
}

// One bit per pixel, 1 for black; every row starts at a whole byte.
export function unpackFax(
  data: Uint8Array,
  width: number,
  rows: number,
  { scheme, twoDimensional, reversedBits }: FaxOptions
): Uint8Array {
  const bits = new BitReader(data, reversedBits);
  const rowBytes = Math.ceil(width / 8);
  const out = new Uint8Array(rowBytes * rows);
  let above: Row = [];
  for (let y = 0; y < rows; y++) {
    let byDifference = scheme === 4;
    if (scheme === 2) {
      bits.alignToByte();
    } else if (scheme === 3) {
      const marked = bits.skipEndOfLine();
      if (twoDimensional) {
        if (!marked) throw tiffError();
        byDifference = bits.bit() === 0;
      }
    }
    above = byDifference ? readRowByDifference(bits, width, above) : readPlainRow(bits, width);
    paint(above, width, out, y * rowBytes);
  }
  return out;
}
