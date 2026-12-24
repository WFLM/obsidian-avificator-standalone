import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { RgbaImage } from "./codec-types";
import { decodeHeic, heifProfile } from "./heic-decoder";
import { DISPLAY_P3, readProfile } from "./icc";
import { decodeJxl } from "./jxl-decoder";
import { colr, fixture, heif, nclx } from "../test-files";
import { ADOBE_RGB, gamma, grayProfile, rgbProfile } from "./test-profiles";
import { decodeTiff } from "./tiff/tiff-decoder";
import * as UTIF from "utif2";

type Decoder = (data: Uint8Array) => Promise<RgbaImage>;

function channelAt(image: RgbaImage, x: number, y: number, channel: number): number {
  return image.data[(y * image.width + x) * 4 + channel] ?? -1;
}

const DECODERS: [string, Decoder][] = [
  ["gradient.heic", decodeHeic],
  // Stored turned, with a note to turn it back.
  ["turned.heic", decodeHeic],
  ["gradient.jxl", decodeJxl],
  ["gradient-lzw.tif", decodeTiff],
  ["gradient-deflate.tif", decodeTiff],
  ["rotated.tif", decodeTiff],
];

for (const [file, decode] of DECODERS) {
  void test(`decodes ${file}`, async () => {
    const image = await decode(fixture(file));
    assert.deepEqual([image.width, image.height], [64, 48]);
    assert.ok(channelAt(image, 0, 24, 0) > 200, "red on the left");
    assert.ok(channelAt(image, 63, 24, 2) > 200, "blue on the right");
  });
}

// The files hold the same numbers; only the colour space they name differs.
void test("converts Display P3 to sRGB", async () => {
  const p3 = await decodeHeic(fixture("p3.heic"));
  const srgb = await decodeHeic(fixture("gradient.heic"));
  const middle = (image: RgbaImage) => [0, 2].map((channel) => channelAt(image, 32, 24, channel));
  const [p3Red = 0, p3Blue = 0] = middle(p3);
  const [red = 0, blue = 0] = middle(srgb);
  assert.ok(p3Red > red + 5 && p3Blue > blue, `${p3Red},${p3Blue} against ${red},${blue}`);
});

const ADOBE = rgbProfile(ADOBE_RGB, gamma(2.2));
const ADOBE_MATRIX = readProfile(ADOBE, false)?.matrix;

void test("finds the colour profile of a HEIC", () => {
  assert.ok(ADOBE_MATRIX);
  const withProfile = colr("prof", ADOBE);
  assert.deepEqual(heifProfile(heif([withProfile]))?.matrix, ADOBE_MATRIX);
  // A profile says more than the numbers.
  assert.deepEqual(heifProfile(heif([nclx(12), withProfile]))?.matrix, ADOBE_MATRIX);
  assert.equal(heifProfile(heif([nclx(12)])), DISPLAY_P3);
  // Android names the primaries of video, 5 and 6, for ordinary photos.
  for (const primaries of [1, 2, 5, 6]) assert.equal(heifProfile(heif([nclx(primaries)])), null);
  assert.equal(heifProfile(heif([])), null);
});

void test("takes the colours of the primary image, not of the others", () => {
  // Thumbnails, gain maps, and HDR versions have colours of their own.
  const boxes = [colr("prof", grayProfile(gamma(1))), nclx(9, 16), nclx(12), colr("prof", ADOBE)];
  assert.equal(heifProfile(heif(boxes, [[3], [1], [2], [4]])), DISPLAY_P3);
  assert.deepEqual(heifProfile(heif(boxes, [[4], [1], [2], [3]]))?.matrix, ADOBE_MATRIX);
  // The colours may be given for the tiles only.
  assert.deepEqual(heifProfile(heif([boxes[0], boxes[3]] as Uint8Array[], [[], [1], [2]]))?.matrix, ADOBE_MATRIX);
});

void test("rejects a HEIC with a damaged colour profile", () => {
  assert.throws(() => heifProfile(heif([colr("prof", new Uint8Array(200))])), /colour profile/);
});

void test("joins the tiles of a HEIC, and rejects it if one is missing", async () => {
  const data = fixture("grid.heic");
  const image = await decodeHeic(data);
  assert.deepEqual([image.width, image.height], [128, 128]);
  for (const y of [10, 120]) {
    assert.ok(channelAt(image, 0, y, 0) > 200 && channelAt(image, 127, y, 2) > 200, `row ${y}`);
  }
  for (const part of [0.9, 0.97]) {
    await assert.rejects(decodeHeic(data.subarray(0, Math.floor(data.length * part))), /damaged/, `${part}`);
  }
});

void test("keeps the opacity of a HEIC, however it is stored", async () => {
  for (const name of ["alpha.heic", "premultiplied.heic"]) {
    const image = await decodeHeic(fixture(name));
    const pixel = [0, 1, 2, 3].map((channel) => channelAt(image, 32, 32, channel));
    assert.ok(pixel.slice(0, 3).every((value) => value >= 250), `${name}: ${pixel.join()}`);
    assert.ok(Math.abs((pixel[3] ?? 0) - 128) <= 1, `${name}: ${pixel.join()}`);
  }
});

void test("decodes the primary image, not the first one", async () => {
  const data = fixture("two.heic");
  assert.equal((await decodeHeic(data)).height, 64);
  const at = Buffer.from(data).indexOf("pitm");
  assert.ok(at > 0);
  // The number of the primary image follows the version and flags.
  data[at + 9] = 2;
  const image = await decodeHeic(data);
  assert.equal(image.height, 48);
  assert.ok(channelAt(image, 0, 24, 0) > 200);
});

// Where the cut leaves the header but not all of the pixel data.
const TRUNCATED: [string, Decoder, Uint8Array][] = [
  ["gradient.heic", decodeHeic, fixture("gradient.heic")],
  ["gradient.jxl", decodeJxl, fixture("gradient.jxl")],
  // UTIF writes the directory first, then the pixels.
  ["TIFF", decodeTiff, new Uint8Array(UTIF.encodeImage(new Uint8Array(64 * 48 * 4).fill(200), 64, 48))],
];

for (const [name, decode, data] of TRUNCATED) {
  void test(`rejects a truncated ${name} and keeps working`, async () => {
    await assert.rejects(decode(data.subarray(0, data.length >> 1)));
    assert.equal((await decode(data)).width, 64);
  });
}

void test("rejects a TIFF cut before its directory", async () => {
  const data = fixture("gradient-lzw.tif");
  await assert.rejects(decodeTiff(data.subarray(0, data.length >> 2)));
});
