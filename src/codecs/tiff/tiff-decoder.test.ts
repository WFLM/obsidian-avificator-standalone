import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fixture } from "../../test-files";
import { ADOBE_RGB, SRGB, gamma, grayProfile, rgbProfile } from "../test-profiles";
import { decodeTiff } from "./tiff-decoder";

type Tags = Record<number, number[] | Uint8Array>;

const SHORT = 3;
const LONG = 4;
const UNDEFINED = 7;

// A little-endian TIFF: header, pixels, directory, then values that don't fit
// in the directory. Tag 273 (strip offsets) is filled in.
function tiff(tags: Tags, pixels: number[], nextDirectory = 0): Uint8Array {
  const all: Tags = {
    256: [2],
    257: [1],
    258: [8, 8, 8],
    259: [1],
    262: [2],
    273: [8],
    277: [3],
    278: [1],
    279: [pixels.length],
    ...tags,
  };
  const entries = Object.entries(all).filter(([, values]) => values.length > 0);
  const directory = 8 + pixels.length + (pixels.length % 2);
  const extra: number[] = [];
  const extraStart = directory + 2 + entries.length * 12 + 4;
  const head = new Uint8Array(extraStart);
  const view = new DataView(head.buffer);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, directory, true);
  head.set(pixels, 8);
  view.setUint16(directory, entries.length, true);
  entries.forEach(([tag, values], index) => {
    const at = directory + 2 + index * 12;
    const type = values instanceof Uint8Array ? UNDEFINED : tag === "273" || tag === "279" ? LONG : SHORT;
    const size = type === UNDEFINED ? 1 : type === LONG ? 4 : 2;
    const bytes = [...values].flatMap((value) =>
      Array.from({ length: size }, (_, byte) => (value >> (8 * byte)) & 255)
    );
    view.setUint16(at, Number(tag), true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, values.length, true);
    if (bytes.length <= 4) {
      head.set(bytes, at + 8);
    } else {
      view.setUint32(at + 8, extraStart + extra.length, true);
      extra.push(...bytes);
    }
  });
  view.setUint32(extraStart - 4, nextDirectory, true);
  return new Uint8Array([...head, ...extra]);
}

const RGB = [10, 20, 30, 40, 50, 60];

async function pixelsOf(data: Uint8Array): Promise<number[]> {
  return [...(await decodeTiff(data)).data];
}

void test("reads RGB", async () => {
  assert.deepEqual(await pixelsOf(tiff({}, RGB)), [10, 20, 30, 255, 40, 50, 60, 255]);
});

void test("reads gray, black and white, and palette images", async () => {
  const gray = { 258: [8], 277: [1] };
  assert.deepEqual(await pixelsOf(tiff({ ...gray, 262: [1] }, [10, 200])), [10, 10, 10, 255, 200, 200, 200, 255]);
  assert.deepEqual(await pixelsOf(tiff({ ...gray, 262: [0] }, [10, 200])), [245, 245, 245, 255, 55, 55, 55, 255]);
  assert.deepEqual(
    await pixelsOf(tiff({ 258: [1], 277: [1], 262: [1] }, [0b01000000])),
    [0, 0, 0, 255, 255, 255, 255, 255]
  );
  const palette = [0, 1, 2, 3, 4, 5].map((value) => value * 0x1000);
  assert.deepEqual(
    await pixelsOf(tiff({ 258: [1], 277: [1], 262: [3], 320: palette }, [0b01000000])),
    [0, 32, 64, 255, 16, 48, 80, 255]
  );
});

void test("reads CMYK", async () => {
  const cmyk = { 258: [8, 8, 8, 8], 277: [4], 262: [5] };
  assert.deepEqual(
    await pixelsOf(tiff(cmyk, [0, 255, 255, 0, 0, 0, 0, 255])),
    [255, 0, 0, 255, 0, 0, 0, 255]
  );
});

void test("keeps straight alpha and undoes premultiplied alpha", async () => {
  const rgba = { 258: [8, 8, 8, 8], 277: [4] };
  const pixels = [100, 50, 0, 128, 0, 0, 0, 0];
  assert.deepEqual(await pixelsOf(tiff({ ...rgba, 338: [2] }, pixels)), pixels);
  assert.deepEqual(await pixelsOf(tiff({ ...rgba, 338: [1] }, pixels)), [199, 100, 0, 128, 0, 0, 0, 0]);
});

void test("reads gray with alpha", async () => {
  const gray = { 258: [8, 8], 262: [1], 277: [2] };
  assert.deepEqual(await pixelsOf(tiff({ ...gray, 338: [2] }, [10, 128, 200, 255])), [10, 10, 10, 128, 200, 200, 200, 255]);
  assert.deepEqual(await pixelsOf(tiff({ ...gray, 338: [1] }, [50, 128, 200, 255])), [100, 100, 100, 128, 200, 200, 200, 255]);
  assert.deepEqual(await pixelsOf(tiff({ ...gray, 262: [0], 338: [2] }, [10, 128, 200, 255])), [245, 245, 245, 128, 55, 55, 55, 255]);
  // 16 bits, low byte first.
  assert.deepEqual(
    await pixelsOf(tiff({ ...gray, 258: [16, 16], 338: [2] }, [99, 10, 99, 128, 99, 200, 255, 255])),
    [10, 10, 10, 128, 200, 200, 200, 255]
  );
});

void test("reads a grayscale JPEG inside a TIFF", async () => {
  const image = await decodeTiff(fixture("gray-jpeg.tif"));
  assert.deepEqual([image.width, image.height], [64, 48]);
  const at = (x: number) => [...image.data.subarray((24 * 64 + x) * 4, (24 * 64 + x) * 4 + 4)];
  assert.ok((at(0)[0] ?? 0) > 240 && (at(63)[0] ?? 255) < 15);
  assert.deepEqual(new Set(at(32).slice(0, 3)).size, 1);
});

void test("converts from a wide colour profile to Display P3", async () => {
  const adobeRgb = rgbProfile(ADOBE_RGB, gamma(2.19921875));
  const { data, colourSpace } = await decodeTiff(tiff({ 34675: adobeRgb }, [200, 120, 60, 0, 0, 0]));
  const [red = 0, green = 0, blue = 0] = data;
  assert.equal(colourSpace, "display-p3");
  // As ImageMagick with LittleCMS does.
  assert.ok(Math.abs(red - 210) <= 1 && Math.abs(green - 126) <= 1 && Math.abs(blue - 68) <= 1, `${red},${green},${blue}`);
});

void test("rejects a TIFF whose colour profile it can't use", async () => {
  await assert.rejects(pixelsOf(tiff({ 34675: grayProfile(gamma(1)) }, [200, 120, 60, 0, 0, 0])), /colour profile/);
});

void test("converts gray and 16-bit images with their profiles", async () => {
  const linear = { 258: [8], 277: [1], 262: [1], 34675: grayProfile(gamma(1)) };
  assert.deepEqual((await pixelsOf(tiff(linear, [55, 255]))).map((value) => Math.round(value / 3)), [43, 43, 43, 85, 85, 85, 85, 85]);
  // Two dark shades that 8 bits can't tell apart.
  const deep = { 258: [16, 16, 16], 34675: rgbProfile(SRGB, gamma(1)) };
  const pixels = await pixelsOf(tiff(deep, [10, 0, 10, 0, 10, 0, 250, 0, 250, 0, 250, 0]));
  assert.ok((pixels[4] ?? 0) - (pixels[0] ?? 0) > 5, pixels.join());
});

void test("reads 2-bit and 4-bit gray", async () => {
  const gray = { 277: [1], 262: [1] };
  assert.deepEqual((await pixelsOf(tiff({ ...gray, 258: [4] }, [0x3f]))).slice(0, 5), [51, 51, 51, 255, 255]);
  assert.deepEqual((await pixelsOf(tiff({ ...gray, 258: [2], 262: [0] }, [0b01110000]))).slice(0, 5), [170, 170, 170, 255, 0]);
});

void test("reads a palette of 8-bit values", async () => {
  const tags = { 258: [1], 277: [1], 262: [3], 320: [10, 20, 30, 40, 50, 60] };
  assert.deepEqual(await pixelsOf(tiff(tags, [0b01000000])), [10, 30, 50, 255, 20, 40, 60, 255]);
});

void test("puts tiles together", async () => {
  // Two tiles of 2×2 for an image of 3×2; the last column is filler.
  const tiles = { 256: [3], 257: [2], 258: [8], 262: [1], 277: [1], 273: [], 278: [], 279: [], 322: [2], 323: [2] };
  const reds = async (data: Uint8Array) => (await pixelsOf(data)).filter((_, index) => index % 4 === 0);
  const plain = tiff({ ...tiles, 324: [8, 12], 325: [4, 4] }, [1, 2, 4, 5, 3, 99, 6, 99]);
  assert.deepEqual(await reds(plain), [1, 2, 3, 4, 5, 6]);
  const packed = tiff({ ...tiles, 259: [32773], 324: [8, 13], 325: [5, 5] }, [3, 1, 2, 4, 5, 3, 3, 99, 6, 99]);
  assert.deepEqual(await reds(packed), [1, 2, 3, 4, 5, 6]);
});

void test("ignores a predictor where it has no meaning", async () => {
  assert.deepEqual(await pixelsOf(tiff({ 317: [2] }, RGB)), [10, 20, 30, 255, 40, 50, 60, 255]);
});

void test("rejects a packed strip that is too short", async () => {
  // PackBits: five bytes for an image of six.
  await assert.rejects(decodeTiff(tiff({ 259: [32773] }, [4, 1, 2, 3, 4, 5])), /TIFF/);
});

// Black runs of every length that has a code of its own, and their
// neighbours; then the same with the edges moved, for the codes of Group 3
// and 4 that refer to the row above. Made by scripts/make-fixtures.sh.
for (const file of ["fax-group4.tif", "fax-group3-2d.tif"]) {
  void test(`reads every run length in ${file}`, async () => {
    const width = 2700;
    const rows: boolean[][] = [];
    const row = (...black: [from: number, to: number][]) =>
      rows.push(Array.from({ length: width }, (_, x) => black.some(([from, to]) => x >= from && x < to)));
    for (let run = 0; run <= width; run++) {
      if (run > 130 && ![0, 1, 63].includes(run % 64)) continue;
      row([0, run]);
      row([3, run]);
      row([run, width]);
      row([run - 3, run + 3]);
    }
    const image = await decodeTiff(fixture(file));
    assert.deepEqual([image.width, image.height], [width, rows.length]);
    const wrong = rows.findIndex((expected, y) =>
      expected.some((black, x) => (image.data[(y * width + x) * 4] === 0) !== black)
    );
    assert.equal(wrong, -1);
  });
}

void test("reads a JPEG whose components are RGB but don't say so", async () => {
  const original = fixture("rgb-jpeg.tif");
  const expected = await decodeTiff(original);
  assert.ok((expected.data[0] ?? 0) > 200 && (expected.data[2] ?? 255) < 60);
  // Old libtiff numbers the components 0, 1, 2 instead of naming them R, G, B.
  const numbered = original.slice();
  let renamed = 0;
  for (let at = 0; at + 9 < numbered.length; at++) {
    const isFrame = numbered[at] === 0xff && numbered[at + 1] === 0xc0;
    const isScan = numbered[at] === 0xff && numbered[at + 1] === 0xda;
    if (!isFrame && !isScan) continue;
    const [first, step] = isFrame ? [at + 10, 3] : [at + 5, 2];
    [0x52, 0x47, 0x42].forEach((name, index) => {
      assert.equal(numbered[first + index * step], name);
      numbered[first + index * step] = index;
    });
    renamed++;
  }
  assert.ok(renamed >= 2);
  assert.deepEqual((await decodeTiff(numbered)).data, expected.data);
});

void test("rejects a JPEG that is cut off or of another size", async () => {
  for (const file of ["rgb-jpeg.tif", "gray-jpeg.tif"]) {
    const original = fixture(file);
    const at = (marker: number) =>
      original.findIndex((byte, index) => byte === 0xff && original[index + 1] === marker);
    const cut = original.slice();
    // No end marker, as if the rest had never been written.
    const end = original.findIndex(
      (byte, index) => index > at(0xda) && byte === 0xff && original[index + 1] === 0xd9
    );
    cut.fill(0, end, end + 2);
    await assert.rejects(decodeTiff(cut), /TIFF/);
    const narrow = original.slice();
    narrow[at(0xc0) + 8] = 40;
    await assert.rejects(decodeTiff(narrow), /TIFF/);
  }
});

void test("rejects a fax with missing rows", async () => {
  const fax = { 258: [1], 259: [4], 262: [0], 277: [1], 256: [8], 278: [2], 257: [2] };
  // One row, then the end.
  await assert.rejects(decodeTiff(tiff(fax, [0b00101111, 0b01000000, 0b00000100, 0b00000000, 0b01000000])), /TIFF/);
});

// Each of these used to give wrong pixels rather than an error.
const UNSUPPORTED: [string, Tags][] = [
  ["Zstandard compression", { 259: [50000] }],
  ["LZMA compression", { 259: [34925] }],
  ["separate colour planes", { 284: [2] }],
  ["floating-point samples", { 339: [3, 3, 3] }],
  ["the floating-point predictor", { 259: [5], 317: [3] }],
  ["Lab", { 262: [8] }],
  ["uncompressed YCbCr", { 262: [6] }],
  ["a second gray sample of unknown meaning", { 258: [8, 8], 277: [2], 262: [1] }],
  ["a fourth sample of unknown meaning", { 258: [8, 8, 8, 8], 277: [4], 256: [1] }],
  ["12-bit samples", { 258: [12, 12, 12] }],
  ["mixed sample sizes", { 258: [8, 8, 16] }],
  ["CMYK with a colour profile", { 258: [8, 8, 8, 8], 277: [4], 256: [1], 262: [5], 34675: new Uint8Array(200) }],
  ["a palette that is too short", { 258: [8], 277: [1], 262: [3], 320: [0, 1, 2] }],
];

for (const [name, tags] of UNSUPPORTED) {
  void test(`rejects ${name}`, async () => {
    await assert.rejects(decodeTiff(tiff(tags, [...RGB, 0, 0])), /TIFF/);
  });
}

void test("rejects missing pixels", async () => {
  await assert.rejects(decodeTiff(tiff({}, RGB.slice(0, 3))), /TIFF/);
  await assert.rejects(decodeTiff(tiff({ 257: [2] }, RGB)), /TIFF/);
});

void test("rejects an impossible size without allocating it", async () => {
  await assert.rejects(decodeTiff(tiff({ 256: [65535], 257: [65535], 259: [5] }, RGB)), /TIFF/);
});

void test("rejects a file cut within the values after its directory", async () => {
  const data = tiff({}, RGB);
  await assert.rejects(decodeTiff(data.subarray(0, data.length - 1)), /TIFF/);
});

void test("doesn't follow a directory that points to itself", async () => {
  const loop = 8 + RGB.length;
  assert.equal((await pixelsOf(tiff({}, RGB, loop))).length, 8);
  // As a child directory (tag 330) and as Exif (tag 34665).
  assert.equal((await pixelsOf(tiff({ 330: [loop], 34665: [loop] }, RGB))).length, 8);
});

void test("rejects random damage or reads it, but never hangs", async () => {
  const original = fixture("gradient-lzw.tif");
  const directory = new DataView(original.buffer).getUint32(4, true);
  const start = Date.now();
  let seed = 1;
  const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  for (let round = 0; round < 300; round++) {
    const data = original.slice();
    for (let change = 0; change < 3; change++) {
      data[directory + next(Math.min(200, data.length - directory))] = next(256);
    }
    await decodeTiff(data).catch(() => undefined);
  }
  assert.ok(Date.now() - start < 20_000);
});
