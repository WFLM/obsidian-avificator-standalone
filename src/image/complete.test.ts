import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isComplete } from "./complete";
import { PNG_SIGNATURE, box, bytes, fixture, int32, pngChunk, zeros } from "../test-files";

const PNG = bytes(PNG_SIGNATURE, pngChunk("IHDR", zeros(13)), pngChunk("IDAT", [1, 2, 3]), pngChunk("IEND"));
const WEBP = bytes("RIFF", [12, 0, 0, 0], "WEBPVP8 ", [0, 0, 0, 0]);

// A colour table, a comment, and an image with a table of its own.
const GIF = bytes(
  "GIF89a", [2, 0, 1, 0, 0x80, 0, 0], zeros(6), [0x21, 0xfe, 2], "hi", [0],
  [0x2c, 0, 0, 0, 0, 2, 0, 1, 0, 0x80], zeros(6), [2, 2, 0x4c, 1, 0], [0x3b]
);

// The picture is at the end, after the directory that says where.
function tiff(offsetsTag: number, countsTag: number): Uint8Array {
  const entry = (tag: number, type: number, count: number, value: number[]) =>
    [...int32(tag).slice(2), ...int32(type).slice(2), ...int32(count), ...value];
  return bytes(
    "MM\0*", int32(8), [0, 2], entry(offsetsTag, 4, 2, int32(38)),
    entry(countsTag, 3, 2, [0, 3, 0, 5]), int32(0), int32(46), int32(49), zeros(8)
  );
}
const STRIPS = tiff(273, 279);
const TILES = tiff(324, 325);

const JXL_START = box("JXL ", "\r\n\x87\n");
const JXL = bytes(JXL_START, box("jxlc", [0xff, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
const JXL_PARTS = bytes(
  JXL_START, box("jxlp", int32(0), [0xff, 0x0a, 1]), box("jxlp", int32(0x80000001), [1, 2, 3, 4, 5, 6])
);

// Little-endian numbers.
const int16le = (value: number) => [value & 255, (value >> 8) & 255];
const int32le = (value: number) => int32(value).reverse();

// 3 pixels wide and 2 high. The rows are filled up to 4 bytes.
function bmp({ bits = 24, compression = 0, height = 2, size = 0, pixels = 24 }): Uint8Array {
  return bytes(
    "BM", int32le(54 + pixels), zeros(4), int32le(54), int32le(40), int32le(3), int32le(height),
    int16le(1), int16le(bits), int32le(compression), int32le(size), zeros(16), zeros(pixels)
  );
}

const FILES = [
  ["PNG", PNG],
  ["JPEG", fixture("rotated.jpg")],
  ["WEBP", WEBP],
  ["HEIC", fixture("gradient.heic")],
  ["HEIC", fixture("grid.heic")],
  ["GIF", GIF],
  ["BMP", bmp({ bits: 32 })],
  ["TIFF", STRIPS],
  ["TIFF", TILES],
  ["JXL", JXL],
  ["JXL", JXL_PARTS],
] as const;

for (const [index, [format, data]] of FILES.entries()) {
  void test(`tells a whole ${format} from a cut one (${index})`, () => {
    assert.equal(isComplete(data, format), true);
    for (const part of [0.5, 0.9]) {
      assert.equal(isComplete(data.subarray(0, Math.floor(data.length * part)), format), false, `${part}`);
    }
    // A GIF needs no end marker, see below.
    const less = format === "GIF" ? 2 : 1;
    assert.equal(isComplete(data.subarray(0, data.length - less), format), false, "a bit less");
    // Cameras and editors may add data of their own at the end.
    assert.equal(isComplete(new Uint8Array([...data, 1, 2, 3, 4, 5, 6, 7, 8, 9]), format), true, "more at the end");
  });
}

void test("takes files made by real programs as whole", () => {
  for (const name of [
    "fax-group3-2d", "fax-group4", "gradient-deflate", "gradient-lzw", "gray-jpeg", "metadata",
    "rgb-jpeg", "rotated",
  ]) {
    assert.equal(isComplete(fixture(`${name}.tif`), "TIFF"), true, name);
  }
  // Its directory is at the end.
  assert.equal(isComplete(fixture("fax-group4.tif").subarray(0, 3000), "TIFF"), false);
  for (const name of ["gradient", "metadata"]) {
    assert.notEqual(isComplete(fixture(`${name}.jxl`), "JXL"), false, name);
  }
});

// Browsers show them.
void test("takes a GIF with a whole image and a faulty end as whole", () => {
  const image = [...GIF.subarray(0, GIF.length - 1)];
  for (const end of [[], [0, 0x3b], [0], [0x21, 0xfe, 9]]) {
    assert.equal(isComplete(bytes(image, end), "GIF"), true, `${end}`);
  }
  assert.equal(isComplete(bytes("GIF89a", zeros(7), [0x3b]), "GIF"), false);
});

void test("tells from the header how long a BMP is", () => {
  for (const [isWhole, data] of [
    [true, bmp({ height: -2, pixels: 24 })],
    [false, bmp({ height: -2, pixels: 12 })],
    // Some programs don't fill up the last row.
    [true, bmp({ pixels: 21 })],
    [false, bmp({ pixels: 20 })],
    [true, bmp({ bits: 1, pixels: 5 })],
    [false, bmp({ bits: 32, compression: 3, pixels: 23 })],
    // Run-length encoded: the header gives the size, or 0.
    [true, bmp({ bits: 8, compression: 1, size: 9, pixels: 9 })],
    [false, bmp({ bits: 8, compression: 1, size: 9, pixels: 8 })],
    [true, bmp({ bits: 8, compression: 1, pixels: 8 })],
    // The header of the first version.
    [true, bytes("BM", zeros(8), int32le(26), int32le(12), int16le(3), int16le(2), int16le(1), int16le(24), zeros(24))],
    [false, bytes("BM", zeros(8), int32le(26), int32le(12), int16le(3), int16le(2), int16le(1), int16le(24), zeros(20))],
    [false, bytes("BM", zeros(20))],
  ] as const) {
    assert.equal(isComplete(data, "BMP"), isWhole, `${data}`);
  }
});

// The system's decoder may cope with it, as with old JPEG in TIFF, or tell what is wrong.
void test("doesn't call a TIFF cut off if it doesn't say where the image ends", () => {
  const entry = (tag: number, count: number, value: number) =>
    [...int32(tag).slice(2), 0, 4, ...int32(count), ...int32(value)];
  const file = (...entries: number[][]) =>
    bytes("MM\0*", int32(8), int32(entries.length).slice(2), ...entries, zeros(40));
  assert.equal(isComplete(file(entry(513, 1, 30)), "TIFF"), true);
  assert.equal(isComplete(file(entry(273, 1, 30)), "TIFF"), true);
  assert.equal(isComplete(file(entry(273, 1, 9000)), "TIFF"), false);
  assert.equal(isComplete(file(entry(273, 1, 30), entry(279, 2, 40)), "TIFF"), true);
  // Decoders take the first of two entries for the same tag.
  assert.equal(isComplete(file(entry(273, 1, 30), entry(273, 1, 9000)), "TIFF"), true);
  // The strip starts where the file ends.
  assert.equal(isComplete(file(entry(273, 1, 62)), "TIFF"), false);
  // The directory itself is cut off.
  const strip = [entry(256, 1, 3), entry(273, 1, 30), entry(279, 1, 9)];
  assert.equal(isComplete(file(...strip), "TIFF"), true);
  assert.equal(isComplete(file(...strip).subarray(0, 24), "TIFF"), false);
  // The list of the strips' sizes isn't in the file.
  assert.equal(isComplete(file(entry(273, 1, 30), entry(279, 2, 9000)), "TIFF"), false);
});

// The app would hang meanwhile.
void test("looks at a damaged TIFF only briefly", () => {
  const count = 20_000;
  const view = new DataView(new ArrayBuffer(10 + count * 12));
  view.setUint32(0, 0x4d4d002a);
  view.setUint32(4, 8);
  view.setUint16(8, count);
  for (let offset = 10; offset < view.byteLength; offset += 12) {
    view.setUint32(offset, (offset % 24 === 10 ? 273 : 279) * 65536 + 4);
    view.setUint32(offset + 4, 50_000);
    view.setUint32(offset + 8, 8);
  }
  const start = performance.now();
  isComplete(new Uint8Array(view.buffer), "TIFF");
  assert.ok(performance.now() - start < 500);
});

void test("looks for the end of the JPEG itself, not of its thumbnail", () => {
  const start = [0xff, 0xd8];
  const end = [0xff, 0xd9];
  const thumbnail = [0xff, 0xe1, 0, 6, ...start, ...end];
  const scan = [0xff, 0xda, 0, 3, 9, 1, 2, 0xff, 0, 3, 0xff, 0xd0, 4];
  // Progressive files have tables between scans, whose bytes may look like the end.
  const table = [0xff, 0xc4, 0, 4, ...end];
  assert.equal(isComplete(bytes(start, thumbnail, scan), "JPEG"), false);
  assert.equal(isComplete(bytes(start, thumbnail, scan, table, scan), "JPEG"), false);
  assert.equal(isComplete(bytes(start, thumbnail, scan, table, scan, end), "JPEG"), true);
});

void test("leaves other formats to their decoders", () => {
  assert.equal(isComplete(new Uint8Array(1), "BMP"), true);
  // Not a TIFF, or one with 64-bit offsets.
  assert.equal(isComplete(bytes("II+\0", zeros(8)), "TIFF"), true);
  // Without boxes, or in a box of no length, JPEG XL doesn't say where it ends.
  assert.equal(isComplete(new Uint8Array([0xff, 0x0a, 1]), "JXL"), null);
  assert.equal(isComplete(bytes(JXL_START, int32(0), "jxlc", [0xff, 0x0a, 1]), "JXL"), null);
});
