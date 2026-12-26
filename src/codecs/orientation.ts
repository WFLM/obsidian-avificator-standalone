import type { RgbaImage } from "./codec-types";

// For each EXIF orientation, where the first output pixel is in the stored image
// of w by h pixels, and the steps from there to the next column and row.
const STEPS: Record<number, (w: number, h: number) => [start: number, column: number, row: number]> = {
  2: (w) => [w - 1, -1, w],
  3: (w, h) => [w * h - 1, -1, -w],
  4: (w, h) => [w * (h - 1), 1, -w],
  5: (w) => [0, w, 1],
  6: (w, h) => [w * (h - 1), -w, 1],
  7: (w, h) => [w * h - 1, -w, -1],
  8: (w) => [w - 1, w, -1],
};

// Turns the stored pixels upright, as EXIF orientation 1 to 8 says; other
// values leave the image as is.
export function applyOrientation(image: RgbaImage, orientation: number): RgbaImage {
  const { width, height, colourSpace } = image;
  const steps = STEPS[orientation]?.(width, height);
  if (!steps) return image;

  const [start, column, row] = steps;
  const turned = orientation >= 5;
  const outWidth = turned ? height : width;
  const outHeight = turned ? width : height;
  const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, width * height);
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);
  const out = new Uint32Array(data.buffer);
  let index = 0;
  for (let y = 0; y < outHeight; y++) {
    let from = start + y * row;
    for (let x = 0; x < outWidth; x++, from += column) out[index++] = pixels[from] ?? 0;
  }
  return { data, width: outWidth, height: outHeight, colourSpace };
}
