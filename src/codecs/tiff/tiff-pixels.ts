// Turns the samples of a TIFF into 8-bit sRGB or Display P3.
import { changesNothing, colourConverter, type RgbProfile } from "../icc";
import { divideByAlpha } from "../premultiplied";
import { PHOTOMETRIC, type TiffImage } from "./tiff-directory";
import { tiffError } from "./tiff-error";

// The value of sample `index` of a row, at the image's own bit depth.
type ReadSample = (rowStart: number, index: number) => number;

function sampleReader(samples: Uint8Array, bits: number): ReadSample {
  if (bits === 8) return (rowStart, index) => samples[rowStart + index] ?? 0;
  if (bits === 16) {
    // UTIF puts the low byte first, whatever the file's order.
    return (rowStart, index) =>
      (samples[rowStart + index * 2] ?? 0) | ((samples[rowStart + index * 2 + 1] ?? 0) << 8);
  }
  const mask = (1 << bits) - 1;
  return (rowStart, index) => {
    const bit = index * bits;
    return ((samples[rowStart + (bit >> 3)] ?? 0) >> (8 - bits - (bit & 7))) & mask;
  };
}

export function toRgba(
  samples: Uint8Array,
  image: TiffImage,
  profile: RgbProfile | null
): Uint8ClampedArray<ArrayBuffer> {
  const { width, height, photometric, bits, palette, premultiplied } = image;
  const perPixel = image.samples;
  const rowBytes = Math.ceil((width * perPixel * bits) / 8);
  if (samples.length < rowBytes * height) throw tiffError();

  const read = sampleReader(samples, bits);
  // 16-bit samples stay whole until the profile is applied, or dark shades
  // would run together.
  const top = bits === 16 ? 65535 : 255;
  const scale = bits < 8 ? 255 / ((1 << bits) - 1) : 1;
  // 8-bit samples may be in Display P3 already.
  const isReady = !profile || (top === 255 && changesNothing(profile));
  const convert = isReady ? null : colourConverter(profile, top);
  const row = bits === 16 ? new Uint16Array(width * 4) : new Uint8ClampedArray(width * 4);
  const rgba = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const start = y * rowBytes;
    for (let x = 0, out = 0, from = 0; x < width; x++, out += 4, from += perPixel) {
      let alpha = top;
      if (photometric === PHOTOMETRIC.rgb) {
        row[out] = read(start, from);
        row[out + 1] = read(start, from + 1);
        row[out + 2] = read(start, from + 2);
        if (perPixel === 4) alpha = read(start, from + 3);
      } else if (photometric === PHOTOMETRIC.palette) {
        const color = read(start, from);
        const size = 1 << bits;
        for (let channel = 0; channel < 3; channel++) {
          row[out + channel] = palette[channel * size + color] ?? 0;
        }
      } else if (photometric === PHOTOMETRIC.cmyk) {
        // Without a profile, as ImageMagick does it.
        const light = 1 - read(start, from + 3) / 255;
        for (let channel = 0; channel < 3; channel++) {
          row[out + channel] = (255 - read(start, from + channel)) * light;
        }
      } else {
        const value = read(start, from) * scale;
        row.fill(photometric === PHOTOMETRIC.whiteIsZero ? top - value : value, out, out + 3);
        if (perPixel === 2) alpha = read(start, from + 1);
      }
      row[out + 3] = alpha;
    }
    if (premultiplied) divideByAlpha(row, top);

    const target = y * width * 4;
    if (convert) {
      convert(row, rgba, target);
    } else if (top === 255) {
      rgba.set(row, target);
    } else {
      for (let index = 0; index < row.length; index++) rgba[target + index] = (row[index] ?? 0) / 257;
    }
  }
  return rgba;
}
