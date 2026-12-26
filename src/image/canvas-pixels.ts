import type { ColourSpace, RgbaImage } from "../codecs/codec-types";
import { errorMessage } from "../error-message";
import { colourSpaceOf } from "./colour-space";
import type { ConvertibleFormat } from "./formats";
import { isAlwaysOpaque } from "./transparency";

// Pixels go through the canvas in tiles: iOS refuses canvases over 16.7 MP,
// photos from recent iPhones are 24 or 48 MP, and reading so much at once would
// freeze the app.
const TILE_SIDE = 1024;

const NOT_DRAWN = "nothing was drawn in all or part of the image";

const MIME_TYPES: Record<ConvertibleFormat, string> = {
  PNG: "image/png",
  JPEG: "image/jpeg",
  WEBP: "image/webp",
  HEIC: "image/heic",
  GIF: "image/gif",
  BMP: "image/bmp",
  TIFF: "image/tiff",
  JXL: "image/jxl",
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// All of the same size; the last ones overlap the ones before.
export function tileRects(width: number, height: number, side: number): Rect[] {
  const size = { width: Math.min(side, width), height: Math.min(side, height) };
  const rects: Rect[] = [];
  for (let y = 0; y < height; y += side) {
    for (let x = 0; x < width; x += side) {
      rects.push({ x: Math.min(x, width - size.width), y: Math.min(y, height - size.height), ...size });
    }
  }
  return rects;
}

// The size with the longer side at most maxSide and the same proportions;
// smaller images keep their size.
export function fittedSize(
  width: number,
  height: number,
  maxSide: number
): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function copyTile(
  target: Uint8ClampedArray,
  targetWidth: number,
  tile: Uint8ClampedArray,
  rect: Rect
): void {
  for (let row = 0; row < rect.height; row++) {
    const start = row * rect.width * 4;
    target.set(
      tile.subarray(start, start + rect.width * 4),
      ((rect.y + row) * targetWidth + rect.x) * 4
    );
  }
}

// Lets the app handle input and draw. Unlike a timer, this isn't slowed down
// while the app is in the background.
function pause(): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve) => {
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

type Context = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

// Shades of gray have the same numbers in every colour space.
const BACKGROUNDS = [1, 4];

function isFilledWith(pixels: Uint8ClampedArray, gray: number): boolean {
  for (let offset = 0; offset < pixels.length; offset++) {
    if (pixels[offset] !== (offset % 4 === 3 ? 255 : gray)) return false;
  }
  return true;
}

// WebKit reports no error when it fails to draw an image, or runs out of memory
// for it: the canvas stays as it was. In an opaque image, empty pixels tell that.
// Others may be empty there, so they are drawn over gray. If nothing else
// comes out, it may be the image's own colour, and another one tells. The tile
// has to cover the canvas, or WebKit clears it first.
function drawTile(
  context: Context,
  bitmap: ImageBitmap,
  rect: Rect,
  isOpaque: boolean,
  colorSpace: ColourSpace
): ImageData {
  const { x, y, width, height } = rect;
  const drawOver = (background: string): ImageData => {
    context.globalCompositeOperation = "copy";
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
    return context.getImageData(0, 0, width, height, { colorSpace });
  };
  if (isOpaque) return drawOver("transparent");
  for (const gray of BACKGROUNDS) {
    const tile = drawOver(`rgb(${gray},${gray},${gray})`);
    if (!isFilledWith(tile.data, gray)) return tile;
  }
  throw new Error(NOT_DRAWN);
}

// All tiles go through one canvas. iOS limits the memory of all canvases
// together and frees it late, so the canvas is emptied at the end.
async function readBitmap(
  bitmap: ImageBitmap,
  isOpaque: boolean,
  wanted: ColourSpace
): Promise<RgbaImage> {
  const { width, height } = bitmap;
  const size = { width: Math.min(TILE_SIDE, width), height: Math.min(TILE_SIDE, height) };
  const canvas =
    typeof OffscreenCanvas === "undefined"
      ? Object.assign(document.createElement("canvas"), size)
      : new OffscreenCanvas(size.width, size.height);
  try {
    const context = canvas.getContext("2d", {
      colorSpace: wanted,
      willReadFrequently: true,
    });
    if (!context) throw new Error("Canvas is not available");
    const data = new Uint8ClampedArray(width * height * 4);
    // Old systems know only sRGB and don't say which one the pixels are in.
    let colourSpace: ColourSpace = "srgb";
    let hasDrawn = false;
    let hasEmpty = false;
    for (const rect of tileRects(width, height, TILE_SIDE)) {
      await pause();
      const tile = drawTile(context, bitmap, rect, isOpaque, wanted);
      if (tile.colorSpace === "display-p3") colourSpace = "display-p3";
      copyTile(data, width, tile.data, rect);
      for (let offset = 3; offset < tile.data.length; offset += 4) {
        if (tile.data[offset] === 0) hasEmpty = true;
        else hasDrawn = true;
      }
      // Frees the tile now; together they are as large as the image, and the
      // system would keep them for a while.
      (tile.data.buffer as Partial<ArrayBuffer>).transfer?.(0);
    }
    // The whole bitmap may be empty, also if WebKit has failed to decode it.
    if (!hasDrawn || (isOpaque && hasEmpty)) throw new Error(NOT_DRAWN);
    return { data, width, height, colourSpace };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

// Rejects if the system can't read the image; the message tells whether it
// was the decoding or the canvas that failed.
export async function decodeNative(
  data: Uint8Array<ArrayBuffer>,
  format: ConvertibleFormat
): Promise<RgbaImage> {
  const bitmap = await createImageBitmap(new Blob([data], { type: MIME_TYPES[format] }), {
    imageOrientation: "from-image",
  });
  try {
    return await readBitmap(bitmap, isAlwaysOpaque(data, format), colourSpaceOf(data, format));
  } catch (error: unknown) {
    throw new Error(
      `The system decoded, but could not hand over, ${bitmap.width}×${bitmap.height} pixels: ${errorMessage(error)}`
    );
  } finally {
    bitmap.close();
  }
}

// Chromium shows no AVIF with a side over 32,768 pixels, though it shows such PNG
// and JPEG images, and systems have limits of their own. The bitmap is tiny to
// save memory; the image is decoded all the same. alpha is the average it
// should have, and the bitmap has it too: at the default quality, or with other
// proportions, Chromium skips most pixels, and a pattern may come out as empty.
export async function canShowAvif(
  avif: Uint8Array,
  { width, height }: { width: number; height: number },
  alpha: number
): Promise<boolean> {
  const blob = new Blob([avif.slice()], { type: "image/avif" });
  try {
    const size = fittedSize(width, height, 32);
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: size.width,
      resizeHeight: size.height,
      resizeQuality: "medium",
    });
    try {
      // Fails if WebKit, which reports no error, has left the bitmap empty. An
      // image that is mostly transparent may look empty at this size.
      if (alpha > 0.25) await readBitmap(bitmap, alpha === 1, "srgb");
    } finally {
      bitmap.close();
    }
    return true;
  } catch (error: unknown) {
    console.warn("The AVIF can't be shown", { error });
    return false;
  }
}

// From 0 to 1.
export function averageAlpha({ data }: RgbaImage): number {
  let sum = 0;
  for (let offset = 3; offset < data.length; offset += 4) sum += data[offset] ?? 0;
  return (sum * 4) / data.length / 255;
}

export async function resizeToFit(image: RgbaImage, maxSide: number): Promise<RgbaImage> {
  const size = fittedSize(image.width, image.height, maxSide);
  if (size.width === image.width && size.height === image.height) return image;
  const { colourSpace } = image;
  const source = new ImageData(image.data, image.width, image.height, { colorSpace: colourSpace });
  const bitmap = await createImageBitmap(source, {
    resizeWidth: size.width,
    resizeHeight: size.height,
    resizeQuality: "high",
  });
  try {
    const opaque = averageAlpha(image) === 1;
    const small = await readBitmap(bitmap, opaque, colourSpace);
    // Resizing may leave an opaque image slightly transparent in places.
    if (opaque) {
      for (let offset = 3; offset < small.data.length; offset += 4) small.data[offset] = 255;
    }
    // Old systems, which don't know colour spaces, give back the numbers they were
    // given, only fewer.
    return "colorSpace" in source ? small : { ...small, colourSpace };
  } finally {
    bitmap.close();
  }
}
