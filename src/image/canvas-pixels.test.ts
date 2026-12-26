import { strict as assert } from "node:assert";
import { test } from "node:test";
import { canShowAvif, copyTile, decodeNative, fittedSize, resizeToFit, tileRects } from "./canvas-pixels";
import { fixture, png, pngChunk } from "../test-files";

// Its cICP chunk names Display P3.
const P3_PNG = png(pngChunk("cICP", [12, 13, 0, 1]));

void test("tiles of one size cover the image", () => {
  assert.deepEqual(tileRects(10, 3, 4), [
    { x: 0, y: 0, width: 4, height: 3 },
    { x: 4, y: 0, width: 4, height: 3 },
    { x: 6, y: 0, width: 4, height: 3 },
  ]);
  const rects = tileRects(8064, 6048, 1024);
  assert.equal(rects.length, 48);
  assert.ok(rects.every((r) => r.width === 1024 && r.height === 1024));
  assert.deepEqual(rects.at(-1), { x: 7040, y: 5024, width: 1024, height: 1024 });
});

void test("shrinks an image to the longer side and keeps its proportions", () => {
  assert.deepEqual(fittedSize(8064, 6048, 2000), { width: 2000, height: 1500 });
  assert.deepEqual(fittedSize(3024, 4032, 2000), { width: 1500, height: 2000 });
  assert.deepEqual(fittedSize(3000, 2001, 1000), { width: 1000, height: 667 });
  assert.deepEqual(fittedSize(10_000, 2, 1000), { width: 1000, height: 1 });
});

void test("never enlarges an image", () => {
  assert.deepEqual(fittedSize(800, 600, 2000), { width: 800, height: 600 });
  assert.deepEqual(fittedSize(2000, 600, 2000), { width: 2000, height: 600 });
});

void test("puts a tile in its place", () => {
  const target = new Uint8ClampedArray(3 * 2 * 4);
  const tile = new Uint8ClampedArray(2 * 4).fill(9);
  copyTile(target, 3, tile, { x: 2, y: 0, width: 1, height: 2 });
  const pixels = Array.from({ length: 6 }, (_, index) => target[index * 4]);
  assert.deepEqual(pixels, [0, 0, 9, 0, 0, 9]);
});

type Pixel = [number, number, number, number];
const colourOf = (style: string): Pixel => {
  if (style === "transparent") return [0, 0, 0, 0];
  const [r = 0, g = 0, b = 0] = (style.match(/\d+/g) ?? []).map(Number);
  return [r, g, b, 255];
};

// Stands in for the browser: a bitmap whose pixel at x has red = x >> 8 and the
// alpha that alphaAt tells, and a canvas that keeps what was drawn. isDrawn
// tells whether the system manages to draw the pixel at x. If
// isLikeBackground, the image has the colour the canvas is filled with first.
function fakeBrowser(
  width: number,
  height: number,
  alphaAt: (x: number) => number = () => 255,
  {
    onRead = () => undefined,
    isDrawn = () => true,
    isLikeBackground = false,
    knowsP3 = true,
  }: {
    onRead?: (width: number, height: number) => void;
    isDrawn?: (x: number) => boolean;
    isLikeBackground?: boolean;
    knowsP3?: boolean;
  } = {}
) {
  const canvases: { width: number; height: number }[] = [];
  const bitmapOptions: unknown[] = [];
  const fills: string[] = [];
  const colourSpaces: unknown[] = [];
  let failContext = false;
  class FakeCanvas {
    constructor(public width: number, public height: number) {
      canvases.push(this);
    }
    getContext(_kind: string, { colorSpace }: { colorSpace: string }) {
      if (failContext) return null;
      colourSpaces.push(colorSpace);
      let pixelAt = (_x: number): Pixel => [0, 0, 0, 0];
      const context = {
        fillStyle: "",
        globalCompositeOperation: "source-over",
        fillRect: () => {
          fills.push(context.fillStyle);
          pixelAt = () => colourOf(context.fillStyle);
        },
        drawImage: (_bitmap: unknown, ...[left, , , , , , w, h]: number[]) => {
          // Otherwise a transparent image would leave what was there before.
          assert.equal(context.globalCompositeOperation, "copy");
          // WebKit clears the canvas first if the image doesn't cover it.
          if (w !== this.width || h !== this.height) pixelAt = () => [0, 0, 0, 0];
          const before = pixelAt;
          pixelAt = (offset) => {
            const x = (left ?? 0) + offset;
            if (!isDrawn(x)) return before(offset);
            return isLikeBackground ? colourOf(fills[0] ?? "") : [x >> 8, 0, 0, alphaAt(x)];
          };
        },
        getImageData: (...[, , w = 0, h = 0, options]: [number, number, number, number, object]) => {
          onRead(w, h);
          const row = Array.from({ length: w }, (_, x) => pixelAt(x)).flat();
          const data = new Uint8ClampedArray(Array.from({ length: h }, () => row).flat());
          return { data, ...(knowsP3 && options) };
        },
      };
      return context;
    }
  }
  const scope = globalThis as unknown as Record<string, unknown>;
  scope.OffscreenCanvas = FakeCanvas;
  scope.createImageBitmap = async (_source: unknown, options: unknown) => {
    bitmapOptions.push(options);
    return { width, height, close: () => undefined };
  };
  return { canvases, bitmapOptions, colourSpaces, fills, failContext: () => (failContext = true) };
}

void test("reads all tiles through one canvas and frees it", async () => {
  const { canvases } = fakeBrowser(8200, 2);
  const image = await decodeNative(new Uint8Array(1), "PNG");
  assert.deepEqual([image.width, image.height], [8200, 2]);
  assert.deepEqual([image.data[0], image.data[4096 * 4], image.data[8192 * 4]], [0, 16, 32]);
  assert.equal(canvases.length, 1);
  assert.deepEqual([canvases[0]?.width, canvases[0]?.height], [0, 0]);
});

// Reading a large photo takes long enough for the app to freeze otherwise.
void test("lets the app work while a large image is read", async () => {
  const events: string[] = [];
  const sizes: number[] = [];
  const onRead = (w: number, h: number) => {
    events.push("read");
    sizes.push(w * h);
  };
  fakeBrowser(8000, 4000, () => 255, { onRead });
  const beat = setInterval(() => events.push("beat"), 0);
  try {
    await decodeNative(new Uint8Array(1), "JPEG");
  } finally {
    clearInterval(beat);
  }
  assert.ok(Math.max(...sizes) <= 1024 * 1024);
  assert.ok(events.includes("beat"));
  assert.ok(events.indexOf("beat") < events.lastIndexOf("read"));
});

void test("tells a canvas failure from an unreadable image", async () => {
  fakeBrowser(2, 2).failContext();
  await assert.rejects(decodeNative(new Uint8Array(1), "PNG"), /system decoded.*Canvas is not available/);
});

// WebKit reports no error when it fails to draw an image.
void test("rejects an image the system didn't draw", async () => {
  fakeBrowser(5000, 2, () => 0);
  await assert.rejects(decodeNative(new Uint8Array(1), "HEIC"), /5000×2.*nothing was drawn/);
});

void test("rejects a JPEG the system drew only in part", async () => {
  const half = (x: number) => (x < 4500 ? 255 : 0);
  fakeBrowser(5000, 2, half);
  await assert.rejects(decodeNative(new Uint8Array(1), "JPEG"), /nothing was drawn/);
  // Other formats may be transparent there.
  fakeBrowser(5000, 2, half);
  assert.equal((await decodeNative(new Uint8Array(1), "PNG")).width, 5000);
});

// The rest would be transparent, as if the image were so there.
void test("rejects an image with transparency if a part of it wasn't drawn", async () => {
  const isDrawn = (x: number) => x < 3000;
  for (const alpha of [255, 100, 0]) {
    fakeBrowser(5000, 2, (x) => (x < 1000 ? 255 : alpha), { isDrawn });
    await assert.rejects(decodeNative(new Uint8Array(1), "PNG"), /nothing was drawn/, `${alpha}`);
  }
});

void test("reads an image of the same colour as an undrawn part", async () => {
  const { fills } = fakeBrowser(2000, 1, undefined, { isLikeBackground: true });
  const { data } = await decodeNative(new Uint8Array(1), "PNG");
  assert.deepEqual([...data.subarray(0, 4)], colourOf(fills[0] ?? ""));
  assert.equal(data[3], 255);
});

void test("rejects any image without transparency that was drawn only in part", async () => {
  const half = (x: number) => (x < 4500 ? 255 : 0);
  fakeBrowser(5000, 2, half);
  const opaque = fixture("gradient.heic");
  await assert.rejects(decodeNative(opaque, "HEIC"), /nothing was drawn/);
  const transparent = fixture("alpha.heic");
  assert.equal((await decodeNative(transparent, "HEIC")).width, 5000);
  fakeBrowser(5000, 2, undefined, { isDrawn: (x) => x < 4500 });
  await assert.rejects(decodeNative(opaque, "HEIC"), /nothing was drawn/);
});

void test("tells an AVIF that can't be shown", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const SIZE = { width: 3200, height: 64 };
  const { bitmapOptions } = fakeBrowser(1, 1);
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 1), true);
  // Chromium averages the pixels only if the image keeps its proportions, and not
  // at the default quality. A pattern may otherwise come out as empty.
  assert.deepEqual(bitmapOptions, [{ resizeWidth: 32, resizeHeight: 1, resizeQuality: "medium" }]);
  assert.equal(warn.mock.callCount(), 0);

  // WebKit makes an empty bitmap if it fails to decode the pixels.
  fakeBrowser(1, 1, () => 0);
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 1), false);
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 0.3), false);
  // This image may be as good as transparent.
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 0.2), true);
  // One that is opaque in part, such as with round corners.
  fakeBrowser(32, 32, (x) => (x < 8 ? 0 : 255));
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 0.9), true);
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 1), false);

  (globalThis as unknown as Record<string, unknown>).createImageBitmap = async () => {
    throw new Error("The source image could not be decoded.");
  };
  assert.equal(await canShowAvif(new Uint8Array(1), SIZE, 0.2), false);
  assert.equal(warn.mock.callCount(), 4);
});

void test("keeps an image within the size limit as it is", async () => {
  const image = { data: new Uint8ClampedArray(3 * 4), width: 1, height: 3, colourSpace: "srgb" } as const;
  assert.equal(await resizeToFit(image, 3), image);
});

void test("rejects an opaque image that was shrunk only in part", async () => {
  (globalThis as unknown as Record<string, unknown>).ImageData = class {};
  const image = (alpha: number) => ({
    data: new Uint8ClampedArray(4 * 4).fill(alpha), width: 4, height: 1, colourSpace: "srgb" as const,
  });
  fakeBrowser(2, 1, (x) => (x === 0 ? 255 : 0));
  await assert.rejects(resizeToFit(image(255), 2), /nothing was drawn/);
  assert.equal((await resizeToFit(image(128), 2)).width, 2);
});

void test("reads an image in the colour space it needs", async () => {
  const { colourSpaces } = fakeBrowser(2, 2);
  assert.equal((await decodeNative(P3_PNG, "PNG")).colourSpace, "display-p3");
  assert.equal((await decodeNative(new Uint8Array(1), "PNG")).colourSpace, "srgb");
  assert.deepEqual(colourSpaces, ["display-p3", "srgb"]);
});

// Old systems ignore the request. Named wrongly, the colours would be too vivid.
void test("goes by the colour space the system has used", async () => {
  fakeBrowser(2, 2, undefined, { knowsP3: false });
  assert.equal((await decodeNative(P3_PNG, "PNG")).colourSpace, "srgb");
});

void test("keeps the colour space when it shrinks an image", async () => {
  const given: unknown[] = [];
  (globalThis as unknown as Record<string, unknown>).ImageData = class {
    colorSpace: unknown;
    constructor(...[, , , settings]: unknown[]) {
      given.push(settings);
      this.colorSpace = (settings as { colorSpace: unknown }).colorSpace;
    }
  };
  for (const colourSpace of ["display-p3", "srgb"] as const) {
    const { colourSpaces } = fakeBrowser(2, 1);
    const data = new Uint8ClampedArray(4 * 4).fill(255);
    assert.equal((await resizeToFit({ data, width: 4, height: 1, colourSpace }, 2)).colourSpace, colourSpace);
    assert.deepEqual(given.pop(), { colorSpace: colourSpace });
    assert.deepEqual(colourSpaces, [colourSpace]);
  }
});

// They take the numbers of a decoded photo as they are, and give them back so.
void test("keeps the colour space of an image that an old system shrinks", async () => {
  (globalThis as unknown as Record<string, unknown>).ImageData = class {};
  for (const colourSpace of ["display-p3", "srgb"] as const) {
    fakeBrowser(2, 1, undefined, { knowsP3: false });
    const data = new Uint8ClampedArray(4 * 4).fill(255);
    const small = await resizeToFit({ data, width: 4, height: 1, colourSpace }, 2);
    assert.equal(small.colourSpace, colourSpace);
  }
});

void test("asks the system to turn photos upright", async () => {
  const { bitmapOptions } = fakeBrowser(2, 2);
  await decodeNative(new Uint8Array(1), "JPEG");
  assert.deepEqual(bitmapOptions, [{ imageOrientation: "from-image" }]);
});

// WebKit gives alpha 254 in places.
void test("an opaque image stays opaque when it is shrunk", async () => {
  (globalThis as unknown as Record<string, unknown>).ImageData = class {};
  const alphas = async (sourceAlpha: number): Promise<number[]> => {
    fakeBrowser(2, 1, () => 254);
    const data = new Uint8ClampedArray(4 * 4).fill(255);
    data[7] = sourceAlpha;
    const { data: small } = await resizeToFit({ data, width: 4, height: 1, colourSpace: "srgb" }, 2);
    return [small[3] ?? 0, small[7] ?? 0];
  };
  assert.deepEqual(await alphas(255), [255, 255]);
  assert.deepEqual(await alphas(128), [254, 254]);
});
