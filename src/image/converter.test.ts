import { strict as assert } from "node:assert";
import { test } from "node:test";
import UTIF from "utif2";
import type { AvifOptions, RgbaImage } from "../codecs/codec-types";
import { Converter, type ConversionSteps } from "./converter";
import { encodeAvif } from "../codecs/avif-encoder";
import { findTopBox, itemContent, itemList } from "./boxes";
import { isComplete } from "./complete";
import { readMetadata } from "./metadata";
import { UnreadableImageError } from "./read-pixels";
import { bytes, fixture, png, pngChunk, zeros } from "../test-files";

const FILE = new Uint8Array([1, 2, 3]);
const AVIF = new Uint8Array([7, 8, 9]);
const OPTIONS = { quality: 55, speed: 6, maxSide: null, stripMetadata: false };

const image = (width: number, height: number): RgbaImage => ({
  data: new Uint8ClampedArray(4), width, height, colourSpace: "srgb",
});

function setUp(changes: Partial<ConversionSteps> = {}) {
  const resized: [number, number, number][] = [];
  const encoded: [number, number, AvifOptions][] = [];
  const steps: ConversionSteps = {
    sources: {
      native: async () => image(400, 300),
      builtin: async () => image(400, 300),
    },
    resize: async (source, maxSide) => {
      resized.push([source.width, source.height, maxSide]);
      return image(maxSide, 1);
    },
    encode: async (source, options) => {
      encoded.push([source.width, source.height, options]);
      return AVIF;
    },
    canShow: async () => true,
    ...changes,
  };
  return { converter: new Converter(steps), resized, encoded };
}

void test("encodes an image with the settings", async () => {
  const { converter, resized, encoded } = setUp();
  assert.equal(await converter.convert(FILE, "BMP", OPTIONS), AVIF);
  assert.deepEqual(encoded, [[400, 300, { quality: 55, speed: 6 }]]);
  assert.deepEqual(resized, []);
});

void test("shrinks an image to the size limit", async () => {
  const { converter, resized, encoded } = setUp();
  await converter.convert(FILE, "BMP", { ...OPTIONS, maxSide: 399 });
  assert.deepEqual(resized, [[400, 300, 399]]);
  assert.equal(encoded[0]?.[0], 399);
});

void test("tells an image that can't be read, and why", async () => {
  const { converter, encoded } = setUp({
    sources: {
      native: async () => {
        throw new Error("no HEIC here");
      },
      builtin: async () => {
        throw new Error("HEIC decoding failed: damaged file");
      },
    },
  });
  await assert.rejects(converter.convert(FILE, "HEIC", OPTIONS), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.equal(error.message, "HEIC decoding failed: damaged file");
    assert.match(String(error.cause), /no HEIC here/);
    return true;
  });
  assert.deepEqual(encoded, []);
});

// Such as one with a side over 32,768 pixels. The original would be deleted.
void test("refuses an AVIF that Obsidian can't show", async () => {
  const shown: Uint8Array[] = [];
  const { converter } = setUp({
    canShow: async (avif) => {
      shown.push(avif);
      return false;
    },
  });
  await assert.rejects(converter.convert(FILE, "BMP", OPTIONS), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.equal(error.message, "Obsidian can't show an AVIF image of 400×300 pixels");
    return true;
  });
  assert.deepEqual(shown, [AVIF]);
});

// It would take long, and then fail, or give an AVIF that Obsidian can't show.
void test("doesn't encode an image that is too long for AVIF", async () => {
  for (const [side, canEncode] of [[65_536, true], [65_537, false]] as const) {
    const { converter, encoded } = setUp({
      sources: { native: async () => image(2, side), builtin: async () => assert.fail() },
    });
    const conversion = converter.convert(FILE, "BMP", OPTIONS);
    if (canEncode) await conversion;
    else {
      await assert.rejects(conversion, (error: Error) => {
        assert.ok(error instanceof UnreadableImageError);
        assert.equal(error.message, `Obsidian can't show an AVIF image of 2×${side} pixels`);
        return true;
      });
    }
    assert.equal(encoded.length, canEncode ? 1 : 0);
  }
});

void test("tells how opaque the AVIF should be when it checks it", async () => {
  const alphas: number[] = [];
  const pixels = (alpha: number): RgbaImage => ({
    data: new Uint8ClampedArray([1, 2, 3, 255, 1, 2, 3, alpha]), width: 2, height: 1, colourSpace: "srgb",
  });
  for (const [alpha, format] of [[255, "BMP"], [0, "BMP"]] as const) {
    const { converter } = setUp({
      sources: {
        native: async () => pixels(alpha),
        builtin: async () => assert.fail(),
      },
      // The pixels are gone once the encoder has them.
      encode: async (image) => {
        structuredClone(image.data, { transfer: [image.data.buffer] });
        return AVIF;
      },
      canShow: async (_avif, size, alpha) => {
        assert.deepEqual(size, { width: 2, height: 1 });
        alphas.push(alpha);
        return true;
      },
    });
    await converter.convert(FILE, format, OPTIONS);
  }
  assert.deepEqual(alphas, [1, 0.5]);
});

void test("adds the metadata of the original, unless it is to be removed", async () => {
  const avif = await encodeAvif(
    { ...image(16, 16), data: new Uint8ClampedArray(16 * 16 * 4).fill(255) },
    { quality: 80, speed: 8 }
  );
  const { converter } = setUp({
    sources: {
      native: async () => {
        throw new Error("no HEIC here");
      },
      // The worker takes the file's memory away.
      builtin: async (_format, data) => {
        structuredClone(data, { transfer: [data.buffer] });
        return image(16, 16);
      },
    },
    encode: async () => avif,
  });
  const expected = await readMetadata(fixture("metadata.heic"), "HEIC");
  assert.ok(expected.exif && expected.xmp);
  // The extension is wrong.
  const kept = await converter.convert(fixture("metadata.heic"), "JPEG", OPTIONS);
  assert.deepEqual(await readMetadata(kept, "HEIC"), expected);

  const options = { ...OPTIONS, stripMetadata: true };
  assert.equal(await converter.convert(fixture("metadata.heic"), "HEIC", options), avif);
});

// EXIF has no number for Display P3; 65535 tells to look elsewhere.
void test("says in the EXIF whether the colours are sRGB", async () => {
  for (const [colourSpace, expected] of [["srgb", 1], ["display-p3", 65535]] as const) {
    const source = { ...image(16, 16), data: new Uint8ClampedArray(16 * 16 * 4).fill(255), colourSpace };
    const { converter } = setUp({
      sources: { native: async () => source, builtin: async () => assert.fail() },
      encode: encodeAvif,
    });
    const avif = await converter.convert(fixture("metadata.jpg"), "JPEG", OPTIONS);
    const meta = findTopBox(avif, "meta");
    const item = meta && itemList(avif, meta).find(({ type }) => type === "Exif");
    const exif = item && itemContent(avif, meta, item.id);
    assert.ok(exif);
    // After how many bytes to skip.
    const [main] = UTIF.decode(exif.slice(4).buffer) as unknown as { exifIFD: Record<string, unknown> }[];
    assert.deepEqual(main?.exifIFD.t40961, [expected]);
  }
});

// Systems turn a JPEG themselves, but not all do so with these formats.
void test("turns PNG and WEBP images upright itself", async () => {
  const stored = (): RgbaImage => ({
    data: new Uint8ClampedArray(new Uint32Array([1, 2, 3, 4, 5, 6]).buffer), width: 3, height: 2, colourSpace: "srgb",
  });
  const seen: Uint8Array[] = [];
  const encoded: RgbaImage[] = [];
  const { converter } = setUp({
    sources: {
      native: async (data) => {
        seen.push(data);
        return stored();
      },
      builtin: async () => stored(),
    },
    encode: async (source) => {
      encoded.push(source);
      return AVIF;
    },
  });
  for (const stripMetadata of [true, false]) {
    for (const [name, format] of [["metadata.png", "PNG"], ["metadata.webp", "WEBP"]] as const) {
      const file = fixture(name);
      const before = file.slice();
      await converter
        .convert(file, format, { ...OPTIONS, stripMetadata })
        // The stand-in isn't an AVIF that metadata can be added to.
        .catch((error: Error) => assert.match(error.message, /metadata/));
      const image = encoded.pop();
      assert.deepEqual([image?.width, image?.height], [2, 3], name);
      assert.deepEqual([...new Uint32Array(image?.data.buffer ?? zeros(0) as never)], [4, 1, 5, 2, 6, 3]);

      // A system that does turn them must not do so as well.
      const given = seen.pop() ?? new Uint8Array();
      const left = await readMetadata(given, format);
      assert.deepEqual(left, { exif: null, xmp: null, turn: 1 });
      assert.ok(isComplete(given, format));
      assert.deepEqual(file, before);
    }
    await converter
      .convert(fixture("metadata.jpg"), "JPEG", { ...OPTIONS, stripMetadata })
      .catch((error: Error) => assert.match(error.message, /metadata/));
    assert.equal(encoded.pop()?.width, 3);
    assert.deepEqual(seen.pop(), fixture("metadata.jpg"));
  }
});

// Better an image without metadata that nothing can read than no image.
void test("converts an image with damaged metadata", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const { converter } = setUp();
  const broken = pngChunk("zTXt", [...bytes("Raw profile type xmp\0\0 not packed")]);
  assert.equal(await converter.convert(png(broken), "PNG", OPTIONS), AVIF);
  assert.equal(warn.mock.callCount(), 1);
});

// Images from the web often have the extension of another format.
void test("goes by the content rather than the extension", async () => {
  const { converter, encoded } = setUp();
  const jpeg = fixture("rotated.jpg");
  await converter.convert(jpeg, "PNG", { ...OPTIONS, stripMetadata: true });
  assert.equal(encoded.length, 1);
  await assert.rejects(converter.convert(jpeg.subarray(0, 300), "PNG", OPTIONS), /cut off/);
});

void test("doesn't convert an AVIF with another extension", async () => {
  const { converter, encoded } = setUp();
  const avif = bytes("\0\0\0\x10ftypavif\0\0\0\0");
  await assert.rejects(converter.convert(avif, "PNG", OPTIONS), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.equal(error.message, "it is an AVIF image already");
    return true;
  });
  assert.deepEqual(encoded, []);
});

void test("doesn't blame the image for a failure of the encoder", async () => {
  const { converter } = setUp({
    encode: async () => {
      throw new Error("out of memory");
    },
  });
  await assert.rejects(converter.convert(FILE, "BMP", OPTIONS), (error: Error) => {
    assert.ok(!(error instanceof UnreadableImageError));
    assert.equal(error.message, "out of memory");
    return true;
  });
});

// Pixels of one large photo already take much of a phone's memory.
void test("converts one image at a time, also after a failure", async () => {
  const events: string[] = [];
  const finish: (() => void)[] = [];
  const { converter } = setUp({
    encode: () =>
      new Promise((resolve, reject) => {
        const first = finish.length === 0;
        finish.push(() => (first ? reject(new Error("failed")) : resolve(AVIF)));
      }),
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const first = converter.convert(FILE, "BMP", OPTIONS, () => events.push("first"));
  const second = converter.convert(FILE, "BMP", OPTIONS, () => events.push("second"));
  await settle();
  assert.deepEqual(events, ["first"]);
  assert.equal(finish.length, 1);

  finish[0]?.();
  await assert.rejects(first, /failed/);
  await settle();
  assert.deepEqual(events, ["first", "second"]);
  finish[1]?.();
  assert.equal(await second, AVIF);
});
