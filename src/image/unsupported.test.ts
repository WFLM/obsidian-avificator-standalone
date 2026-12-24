import { strict as assert } from "node:assert";
import { test } from "node:test";
import { bytes, colr, fixture, heif, int32, nclx, zeros } from "../test-files";
import { detectFormat, type ConvertibleFormat } from "./formats";
import { unsupportedKind } from "./unsupported";

void test("has nothing against ordinary images", () => {
  for (const name of [
    "gradient.heic", "alpha.heic", "p3.heic", "grid.heic", "gradient.jxl", "metadata.jxl",
    "metadata.tif", "gradient-lzw.tif", "rotated.jpg", "metadata.png",
  ]) {
    const data = fixture(name);
    assert.equal(unsupportedKind(data, detectFormat(data) as ConvertibleFormat), null, name);
  }
});

// Raw photos start so, and the system may take the preview for the image.
void test("rejects a TIFF that starts with a preview", () => {
  const tiff = (subfileType: number) =>
    bytes("MM\0*", int32(8), [0, 1], [0, 254, 0, 4], int32(1), int32(subfileType), int32(0));
  assert.match(unsupportedKind(tiff(1), "TIFF") ?? "", /starts with a preview/);
  for (const other of [0, 2]) assert.equal(unsupportedKind(tiff(other), "TIFF"), null);
});

// Their pages aren't counted.
void test("rejects a BigTIFF", () => {
  for (const start of ["II+\0", "MM\0+"]) {
    assert.match(unsupportedKind(bytes(start, zeros(60)), "TIFF") ?? "", /TIFF/);
  }
});

void test("rejects a HEIC with HDR or wide colours", () => {
  for (const [primaries, transfer] of [[9, 16], [9, 18], [12, 16], [9, 1], [11, 13]] as const) {
    const data = heif([nclx(primaries, transfer)]);
    assert.match(unsupportedKind(data, "HEIC") ?? "", /colours/, `${primaries}, ${transfer}`);
    // A profile says more than the numbers.
    const profile = colr("prof", bytes([0, primaries, 0, transfer], zeros(12), "RGB "));
    assert.equal(unsupportedKind(heif([nclx(primaries, transfer), profile]), "HEIC"), null);
    // So do iPhone photos have an HDR version.
    assert.equal(unsupportedKind(heif([nclx(12), nclx(primaries, transfer)], [[1], [2]]), "HEIC"), null);
  }
  assert.equal(unsupportedKind(heif([nclx(12)]), "HEIC"), null);
});

// The start of files made with cjxl.
const JXL: [string, string, RegExp | null][] = [
  ["PQ", "ff0a4104fc24e4d1230e07000000800013080100640167", /HDR/],
  ["HLG", "ff0a4104fc24e41908f41800000000020013080100200167", /HDR/],
  ["gray PQ with transparency", "ff0a4104b0297ac4e10000000010004c801000f8006713", /HDR/],
  ["PQ with primaries of its own", "ff0a41041020045e9700882308f824019f24e09308f824804f1260ead023", /HDR/],
  ["linear", "ff0a41c0823c5a04081010008c004b12c582055220fd628c172f", null],
  ["premultiplied", "ff0a41c0002801081010008c004b12c582055220fd628c17", /transparency/],
  ["premultiplied, 16 bits", "ff0a41f023f8811208101000a8004b12c582055260fdc518", /transparency/],
  ["premultiplied gray", "ff0a41c00088e2460810100054004b12c5820552209d3106", /transparency/],
];
void test("rejects a JPEG XL that the bundled decoder gets wrong", () => {
  for (const [name, hex, problem] of JXL) {
    const codestream = new Uint8Array(Buffer.from(hex, "hex"));
    // The header may be spread over the parts of a file.
    const boxes = bytes(
      [0, 0, 0, 12], "JXL ", [13, 10, 0x87, 10],
      ...[codestream.subarray(0, 5), codestream.subarray(5)].map((part, index) =>
        bytes(int32(part.length + 12), "jxlp", int32(index), part)
      )
    );
    for (const data of [codestream, boxes]) {
      const kind = unsupportedKind(data, "JXL");
      if (problem) assert.match(kind ?? "", problem, name);
      else assert.equal(kind, null, name);
    }
  }
});

type Field = [value: number, bits: number];
// A codestream of 8×8 pixels with these fields after the size, lowest bit first.
const jxl = (...fields: Field[]) => {
  const bits = [[1, 1], [0, 5], [1, 3], ...fields].flatMap(([value = 0, count = 0]) =>
    Array.from({ length: count }, (_, index) => (value >> index) & 1)
  );
  const at = (index: number) => bits.slice(index * 8, index * 8 + 8).reduceRight((sum, bit) => sum * 2 + bit, 0);
  return bytes([0xff, 0x0a], Array.from({ length: Math.ceil(bits.length / 8) }, (_, index) => at(index)), zeros(8));
};
const DEFAULT: Field = [1, 1];
const NOT_DEFAULT: Field[] = [[0, 1], [0, 1]];
const BITS_8: Field[] = [[0, 1], [0, 2]];
const BITS_16_FLOAT: Field[] = [[1, 1], [1, 2], [4, 4]];
const ENOUGH: Field = [1, 1];
const NO_CHANNELS: Field = [0, 2];
const NO_XYB: Field = [0, 1];
const RGB: Field = [0, 2];
const D65: Field = [1, 2];
const SRGB: Field = [1, 2];
// 2 + 14: the PQ transfer.
const PQ: Field[] = [[0, 1], [2, 2], [14, 4]];

void test("reads the parts of a JPEG XL header that depend on others", () => {
  const start = [...NOT_DEFAULT, ...BITS_8, ENOUGH, NO_CHANNELS, NO_XYB];
  const kind = (...fields: Field[]) => unsupportedKind(jxl(...fields), "JXL");
  const colours: Field[] = [RGB, D65, SRGB, ...PQ];
  assert.match(kind(...start, [0, 1], [0, 1], ...colours) ?? "", /HDR/);
  const float = [...NOT_DEFAULT, ...BITS_16_FLOAT, ENOUGH, NO_CHANNELS, NO_XYB];
  assert.match(kind(...float, [0, 1], [0, 1], ...colours) ?? "", /HDR/);
  // With a profile, or in XYB, nothing more is said about the colours.
  assert.equal(kind(...start, [0, 1], [1, 1], ...colours), null);
  assert.equal(kind(...start, [0, 1], [0, 1], [2, 2], [0, 4], D65, SRGB, ...PQ), null);
  // The exponent, 0.4545466, looks like PQ.
  assert.equal(kind(...start, [0, 1], [0, 1], RGB, D65, SRGB, [1, 1], [4_545_466, 24]), null);
  // Only for an alpha channel does a bit say whether it is premultiplied.
  const channel = (type: number): Field[] =>
    [...NOT_DEFAULT, ...BITS_8, ENOUGH, [1, 2], [0, 1], [type, 2], ...BITS_8, [0, 2], [0, 2], [1, 1], DEFAULT];
  assert.match(kind(...channel(0)) ?? "", /transparency/);
  assert.equal(kind(...channel(1)), null);
});

void test("leaves damaged files to the decoders", () => {
  const files: [Uint8Array, ConvertibleFormat][] = [
    [fixture("gradient-lzw.tif"), "TIFF"], [heif([nclx(12)]), "HEIC"], [fixture("gradient.jxl"), "JXL"],
  ];
  for (const [data, format] of files) {
    for (let length = 0; length < Math.min(data.length, 300); length++) {
      assert.doesNotThrow(() => unsupportedKind(data.slice(0, length), format));
    }
  }
  assert.equal(unsupportedKind(new Uint8Array(500).fill(0xff), "JXL"), null);
});
