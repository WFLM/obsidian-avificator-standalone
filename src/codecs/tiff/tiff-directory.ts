// Reads the first directory of a TIFF and checks that the decoder can handle
// the image. UTIF's own reader follows directory loops forever, and its
// decoder gives wrong pixels, not an error, for anything it doesn't know.
import { viewOf } from "../../image/bytes";
import { tiffError } from "./tiff-error";
import { unpackFax } from "./tiff-fax";
import { checkJpeg, markAsRgb } from "./tiff-jpeg";
import { unpackDeflate, unpackLzw, unpackPackBits } from "./tiff-unpack";

const TAG = {
  width: 256,
  height: 257,
  bitsPerSample: 258,
  compression: 259,
  photometric: 262,
  fillOrder: 266,
  stripOffsets: 273,
  orientation: 274,
  samplesPerPixel: 277,
  rowsPerStrip: 278,
  stripByteCounts: 279,
  planarConfiguration: 284,
  faxOptions: 292,
  predictor: 317,
  palette: 320,
  tileWidth: 322,
  tileHeight: 323,
  tileOffsets: 324,
  tileByteCounts: 325,
  extraSamples: 338,
  sampleFormat: 339,
  jpegTables: 347,
  iccProfile: 34675,
} as const;

export const PHOTOMETRIC = {
  whiteIsZero: 0,
  blackIsZero: 1,
  rgb: 2,
  palette: 3,
  cmyk: 5,
  yCbCr: 6,
} as const;

type TiffTags = Map<number, number[] | Uint8Array>;

export interface TiffImage {
  // For UTIF.
  tags: TiffTags;
  // What the strip or tile offsets in the tags refer to.
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  // What the samples are once UTIF has unpacked them.
  photometric: number;
  samples: number;
  bits: number;
  premultiplied: boolean;
  // All reds, then all greens, then all blues, in 8 bits.
  palette: number[];
  icc: Uint8Array | null;
  isGray: boolean;
  orientation: number;
}

const KNOWN_TAGS = new Set<number>(Object.values(TAG));

// More than any camera makes; the encoder gives up earlier.
const MAX_PIXELS = 200_000_000;

const NONE = 1;
const FAX = [2, 3, 4] as const;
const LZW = 5;
const JPEG = 7;
const DEFLATE = 8;
const OLD_DEFLATE = 32946;
const PACK_BITS = 32773;

// size is how many bytes to get, blockWidth how many pixels a row has.
type Unpack = (data: Uint8Array, size: number, blockWidth: number) => Uint8Array;

const UNPACKERS: Record<number, Unpack> = {
  [LZW]: unpackLzw,
  [DEFLATE]: unpackDeflate,
  [OLD_DEFLATE]: unpackDeflate,
  [PACK_BITS]: unpackPackBits,
};

// The sample sizes that tiff-pixels.ts converts for each kind of image.
const SAMPLE_BITS: Record<number, number[]> = {
  [PHOTOMETRIC.whiteIsZero]: [1, 2, 4, 8, 16],
  [PHOTOMETRIC.blackIsZero]: [1, 2, 4, 8, 16],
  [PHOTOMETRIC.rgb]: [8, 16],
  [PHOTOMETRIC.palette]: [1, 2, 4, 8],
  [PHOTOMETRIC.cmyk]: [8],
  [PHOTOMETRIC.yCbCr]: [8],
};

function check(condition: boolean, problem: string): asserts condition {
  if (!condition) throw tiffError(problem);
}

function readTags(data: Uint8Array): TiffTags {
  check(data.length >= 8, "damaged file");
  const view = viewOf(data);
  const order = view.getUint16(0);
  const little = order === 0x4949;
  check((little || order === 0x4d4d) && view.getUint16(2, little) === 42, "not a TIFF");

  const directory = view.getUint32(4, little);
  check(directory + 2 <= data.length, "damaged file");
  const count = view.getUint16(directory, little);
  check(directory + 2 + count * 12 <= data.length, "damaged file");

  const tags: TiffTags = new Map();
  for (let index = 0; index < count; index++) {
    const entry = directory + 2 + index * 12;
    const tag = view.getUint16(entry, little);
    if (!KNOWN_TAGS.has(tag)) continue;
    const type = view.getUint16(entry + 2, little);
    const length = view.getUint32(entry + 4, little);
    // BYTE and UNDEFINED, SHORT, or LONG: all the known tags use these.
    const size = type === 1 || type === 7 ? 1 : type === 3 ? 2 : type === 4 ? 4 : 0;
    check(size > 0 && length > 0, "damaged file");
    const start = length * size <= 4 ? entry + 8 : view.getUint32(entry + 8, little);
    check(start + length * size <= data.length, "damaged file");
    if (size === 1) {
      tags.set(tag, data.slice(start, start + length));
    } else {
      const values = new Array<number>(length);
      for (let item = 0; item < length; item++) {
        const at = start + item * size;
        values[item] = size === 2 ? view.getUint16(at, little) : view.getUint32(at, little);
      }
      tags.set(tag, values);
    }
  }
  return tags;
}

// Checks that every strip or tile is there, and unpacks them if UTIF can't be
// trusted to; the tags then describe the unpacked data.
function readPixelData(
  tags: TiffTags,
  data: Uint8Array,
  compression: number,
  width: number,
  height: number,
  bitsPerPixel: number,
  unpack: Unpack | undefined
): Uint8Array<ArrayBuffer> {
  const first = (tag: number, fallback: number) => tags.get(tag)?.[0] ?? fallback;
  const tiled = tags.has(TAG.tileWidth);
  const blockWidth = tiled ? first(TAG.tileWidth, 0) : width;
  const blockHeight = tiled
    ? first(TAG.tileHeight, 0)
    : Math.min(first(TAG.rowsPerStrip, height), height);
  check(blockWidth > 0 && blockHeight > 0, "damaged file");

  const offsetsTag = tiled ? TAG.tileOffsets : TAG.stripOffsets;
  const countsTag = tiled ? TAG.tileByteCounts : TAG.stripByteCounts;
  const offsets = tags.get(offsetsTag) ?? [];
  const counts = tags.get(countsTag) ?? [];
  const blocks = Math.ceil(width / blockWidth) * Math.ceil(height / blockHeight);
  check(offsets.length === blocks && counts.length === blocks, "damaged file");
  check(blocks * blockWidth * blockHeight <= 2 * MAX_PIXELS, "the image is too large");

  const rowBytes = Math.ceil((blockWidth * bitsPerPixel) / 8);
  // Tiles are always whole; the last strip has only the rows that are left.
  const blockBytes = (index: number) =>
    rowBytes * (tiled ? blockHeight : Math.min(blockHeight, height - index * blockHeight));
  const samples = first(TAG.samplesPerPixel, 1);
  const packed = (index: number) => {
    const start = offsets[index] ?? 0;
    const end = start + (counts[index] ?? 0);
    check(end > start && end <= data.length, "the file is cut off");
    return data.subarray(start, end);
  };

  if (!unpack) {
    for (let index = 0; index < blocks; index++) {
      const block = packed(index);
      if (compression === JPEG) checkJpeg(block, blockWidth, blockBytes(index) / rowBytes, samples);
      else check(block.length >= blockBytes(index), "the file is cut off");
    }
    return data.slice();
  }

  // The header stays: UTIF reads the byte order from it.
  const unpacked = new Uint8Array(8 + rowBytes * (tiled ? blockHeight * blocks : height));
  unpacked.set(data.subarray(0, 8));
  const newOffsets: number[] = [];
  const newCounts: number[] = [];
  let offset = 8;
  for (let index = 0; index < blocks; index++) {
    const size = blockBytes(index);
    const block = unpack(packed(index), size, blockWidth);
    check(block.length === size, "damaged file");
    unpacked.set(block, offset);
    newOffsets.push(offset);
    newCounts.push(size);
    offset += size;
  }
  tags.set(TAG.compression, [NONE]);
  tags.set(offsetsTag, newOffsets);
  tags.set(countsTag, newCounts);
  return unpacked;
}

export function readTiffDirectory(data: Uint8Array): TiffImage {
  const tags = readTags(data);
  const first = (tag: number, fallback: number) => tags.get(tag)?.[0] ?? fallback;

  const width = first(TAG.width, 0);
  const height = first(TAG.height, 0);
  check(width > 0 && height > 0, "damaged file");
  check(width * height <= MAX_PIXELS, "the image is too large");

  const samples = first(TAG.samplesPerPixel, 1);
  const bits = first(TAG.bitsPerSample, 1);
  const photometric = first(TAG.photometric, -1);
  const compression = first(TAG.compression, NONE);
  const faxScheme = FAX.find((scheme) => scheme === compression);
  const fax = faxScheme !== undefined;
  const unpack: Unpack | undefined = fax
    ? (packed, size, blockWidth) =>
        unpackFax(packed, blockWidth, size / Math.ceil(blockWidth / 8), {
          scheme: faxScheme,
          twoDimensional: (first(TAG.faxOptions, 0) & 1) === 1,
          reversedBits: first(TAG.fillOrder, 1) === 2,
        })
    : UNPACKERS[compression];
  const predictable = [LZW, DEFLATE, OLD_DEFLATE].includes(compression);

  check(
    compression === NONE || compression === JPEG || unpack !== undefined,
    `compression ${compression} is not supported`
  );
  const uniform = (tag: number, value: number) =>
    Array.from(tags.get(tag) ?? []).every((item) => item === value);
  check(
    (SAMPLE_BITS[photometric] ?? []).includes(bits) &&
      uniform(TAG.bitsPerSample, bits) &&
      uniform(TAG.sampleFormat, 1),
    "this kind of colour is not supported"
  );
  check(samples === 1 || first(TAG.planarConfiguration, 1) === 1, "separate colour planes are not supported");
  check(fax || first(TAG.fillOrder, 1) === 1, "this bit order is not supported");
  check(!fax || (bits === 1 && samples === 1), "damaged file");
  check([1, 2].includes(first(TAG.fillOrder, 1)), "damaged file");

  if (predictable) {
    const predictor = first(TAG.predictor, 1);
    check(predictor === 1 || (predictor === 2 && bits >= 8), "this predictor is not supported");
  } else {
    // Has no meaning with other compression, but UTIF would apply it.
    tags.delete(TAG.predictor);
  }

  const extra = first(TAG.extraSamples, 0);
  const knownAlpha = extra === 1 || extra === 2;
  switch (photometric) {
    case PHOTOMETRIC.rgb:
      check(samples === 3 || (samples === 4 && knownAlpha), "this kind of colour is not supported");
      break;
    case PHOTOMETRIC.yCbCr:
      check(samples === 3 && compression === JPEG, "this kind of colour is not supported");
      break;
    case PHOTOMETRIC.cmyk:
      // Colours for print can't be told without the profile, and those are
      // lookup tables.
      check(
        samples === 4 && compression !== JPEG && !tags.has(TAG.iccProfile),
        "this kind of colour is not supported"
      );
      break;
    case PHOTOMETRIC.palette:
      check(samples === 1 && (tags.get(TAG.palette)?.length ?? 0) >= 3 * 2 ** bits, "damaged file");
      break;
    default:
      check(
        samples === 1 || (samples === 2 && bits >= 8 && knownAlpha && compression !== JPEG),
        "this kind of colour is not supported"
      );
  }
  check(
    compression !== JPEG || (bits === 8 && (samples === 3 || photometric === PHOTOMETRIC.blackIsZero)),
    "this kind of colour is not supported"
  );

  const pixelData = readPixelData(tags, data, compression, width, height, bits * samples, unpack);
  const isGray = photometric === PHOTOMETRIC.whiteIsZero || photometric === PHOTOMETRIC.blackIsZero;
  if (compression === JPEG) {
    const tables = tags.get(TAG.jpegTables);
    if (photometric === PHOTOMETRIC.rgb) {
      tags.set(TAG.jpegTables, markAsRgb(tables instanceof Uint8Array ? tables : undefined));
    }
    // UTIF unpacks every JPEG as RGB.
    tags.set(TAG.photometric, [PHOTOMETRIC.rgb]);
    tags.set(TAG.samplesPerPixel, [3]);
    tags.set(TAG.bitsPerSample, [8, 8, 8]);
  }

  const palette = Array.from(tags.get(TAG.palette) ?? []);
  // Palettes should have 16-bit values, but some writers use 8 bits.
  const paletteScale = palette.some((value) => value > 255) ? 257 : 1;
  const icc = tags.get(TAG.iccProfile);
  return {
    data: pixelData,
    tags,
    width,
    height,
    photometric: compression === JPEG ? PHOTOMETRIC.rgb : photometric,
    samples: compression === JPEG ? 3 : samples,
    bits,
    premultiplied: photometric !== PHOTOMETRIC.cmyk && samples % 2 === 0 && extra === 1,
    palette: palette.map((value) => value / paletteScale),
    icc: icc instanceof Uint8Array ? icc : null,
    isGray,
    orientation: first(TAG.orientation, 1),
  };
}
