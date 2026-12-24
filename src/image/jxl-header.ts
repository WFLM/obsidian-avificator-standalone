// Reads the header at the start of a JPEG XL codestream, ISO/IEC 18181-1.
import { childBoxes } from "./boxes";
import { concat } from "./bytes";

export interface JxlHeader {
  isAnimated: boolean;
  // Whether the colours are in PQ or HLG.
  isHdr: boolean;
  // Whether the colours are multiplied by the opacity already.
  isPremultiplied: boolean;
}

// Much more than a header takes.
const MAX_HEADER = 10_000;

function codestreamOf(data: Uint8Array): Uint8Array {
  if (data[0] === 0xff) return data;
  const parts: Uint8Array[] = [];
  for (const { type, start, end } of childBoxes(data, 0, data.length)) {
    if (type === "jxlc") return data.subarray(start, end);
    // The number of the part comes before the content.
    if (type === "jxlp") parts.push(data.subarray(start + 4, Math.min(end, start + 4 + MAX_HEADER)));
  }
  return concat(parts);
}

// How many bits a number has, and what to add to it.
type Choice = [size: number, offset: number];
type Choices = [Choice, Choice, Choice, Choice];

const ENUM: Choices = [[0, 0], [0, 1], [4, 2], [6, 18]];
const SIDE: Choices = [[9, 1], [13, 1], [18, 1], [30, 1]];
const PREVIEW_SIDE: Choices = [[6, 1], [8, 65], [10, 321], [12, 1345]];
const PREVIEW_SIDE_IN_8: Choices = [[0, 16], [0, 32], [5, 1], [9, 33]];
const CHANNEL_COUNT: Choices = [[0, 0], [0, 1], [4, 2], [12, 1]];
const SCALE: Choices = [[0, 0], [0, 3], [0, 4], [3, 1]];
const NAME_LENGTH: Choices = [[0, 0], [4, 0], [5, 16], [10, 48]];
const FILTER_COLOUR: Choices = [[0, 1], [2, 0], [4, 3], [8, 19]];
const COORDINATE: Choices = [[19, 0], [19, 524_288], [20, 1_048_576], [21, 2_097_152]];

// Kinds of channels besides the colours.
const ALPHA = 0;
const SPOT_COLOUR = 2;
const COLOUR_FILTER = 5;
// Colour spaces.
const GRAY = 1;
const XYB = 2;
// For the white point and the primaries.
const CUSTOM = 2;
const HDR_TRANSFERS = [16, 18];

// Bits past the end count as 0.
class BitReader {
  // After the two bytes that mark a codestream.
  private position = 16;

  constructor(private readonly data: Uint8Array) {}

  bits(count: number): number {
    let value = 0;
    for (let index = 0; index < count; index++, this.position++) {
      const bit = ((this.data[this.position >> 3] ?? 0) >> (this.position & 7)) & 1;
      value += bit * 2 ** index;
    }
    return value;
  }

  flag(): boolean {
    return this.bits(1) === 1;
  }

  number(choices: Choices): number {
    const [size, offset] = choices[this.bits(2)] ?? choices[0];
    return this.bits(size) + offset;
  }

  // The width follows only if it isn't given as a ratio.
  skipSize(skipSide: () => void): void {
    skipSide();
    if (this.bits(3) === 0) skipSide();
  }

  skipImageSize(): void {
    const isSmall = this.flag();
    this.skipSize(() => (isSmall ? this.bits(5) : this.number(SIDE)));
  }

  skipBitDepth(): void {
    const isFloat = this.flag();
    // The last of the choices has a number.
    if (this.bits(2) === 3) this.bits(6);
    if (isFloat) this.bits(4);
  }

  skipPoints(count: number): void {
    for (let left = count * 2; left > 0; left--) this.number(COORDINATE);
  }
}

export function jxlHeader(data: Uint8Array): JxlHeader {
  const header: JxlHeader = { isAnimated: false, isHdr: false, isPremultiplied: false };
  const reader = new BitReader(codestreamOf(data));

  reader.skipImageSize();
  const isAllDefault = reader.flag();
  if (isAllDefault) return header;
  const hasExtraFields = reader.flag();
  if (hasExtraFields) {
    reader.bits(3); // Orientation
    if (reader.flag()) reader.skipImageSize(); // Size to show the image at
    if (reader.flag()) {
      const choices = reader.flag() ? PREVIEW_SIDE_IN_8 : PREVIEW_SIDE;
      reader.skipSize(() => reader.number(choices));
    }
    header.isAnimated = reader.flag();
    // Never converted, so the rest doesn't matter.
    if (header.isAnimated) return header;
  }

  reader.skipBitDepth();
  reader.flag(); // Whether 16 bits are enough to decode
  for (let left = reader.number(CHANNEL_COUNT); left > 0; left--) {
    const isPlainAlpha = reader.flag();
    if (isPlainAlpha) continue;
    const kind = reader.number(ENUM);
    reader.skipBitDepth();
    reader.number(SCALE);
    for (let length = reader.number(NAME_LENGTH); length > 0; length--) reader.bits(8);
    if (kind === ALPHA && reader.flag()) header.isPremultiplied = true;
    if (kind === SPOT_COLOUR) reader.bits(64);
    if (kind === COLOUR_FILTER) reader.number(FILTER_COLOUR);
  }

  reader.flag(); // Whether the pixels are stored in XYB
  const isSrgb = reader.flag();
  if (isSrgb) return header;
  const hasProfile = reader.flag();
  const space = reader.number(ENUM);
  if (hasProfile || space === XYB) return header;
  if (reader.number(ENUM) === CUSTOM) reader.skipPoints(1); // White point
  if (space !== GRAY && reader.number(ENUM) === CUSTOM) reader.skipPoints(3); // Primaries
  const hasGamma = reader.flag();
  header.isHdr = !hasGamma && HDR_TRANSFERS.includes(reader.number(ENUM));
  return header;
}
