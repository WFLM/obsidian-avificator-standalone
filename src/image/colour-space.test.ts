import { strict as assert } from "node:assert";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { ADOBE_RGB, P3, SRGB, gamma, rgbProfile } from "../codecs/test-profiles";
import {
  bytes, colr, fixture, heif, int32, jpeg, nclx, png, pngChunk, riff, segment, zeros,
} from "../test-files";
import { colourSpaceOf } from "./colour-space";
import type { ConvertibleFormat } from "./formats";

const WIDE = rgbProfile(P3, gamma(2.2));
const NARROW = rgbProfile(SRGB, gamma(2.2));

const pngProfile = (profile: Uint8Array) =>
  pngChunk("iCCP", [...bytes("ICC profile\0\0", deflateSync(profile))]);
// A part of a profile, with its number and how many there are.
const jpegPart = (part: number, count: number, content: Uint8Array) =>
  segment(0xe2, "ICC_PROFILE\0", [part, count], content);
// Big-endian, with the profile as the only entry.
const tiff = (profile: Uint8Array) =>
  bytes("MM\0*", int32(8), [0, 1], [0x87, 0x73, 0, 7], int32(profile.length), int32(26), int32(0), profile);

const FILES: [ConvertibleFormat, (profile: Uint8Array) => Uint8Array][] = [
  ["JPEG", (profile) => jpeg(jpegPart(1, 1, profile))],
  ["PNG", (profile) => png(pngProfile(profile))],
  ["WEBP", (profile) => riff(["VP8X", zeros(10)], ["ICCP", [...profile]])],
  ["HEIC", (profile) => heif([colr("prof", profile)])],
  ["TIFF", tiff],
];

for (const [format, file] of FILES) {
  void test(`reads the colour profile of a ${format}`, () => {
    assert.equal(colourSpaceOf(file(WIDE), format), "display-p3");
    assert.equal(colourSpaceOf(file(rgbProfile(ADOBE_RGB, gamma(2.2))), format), "display-p3");
    assert.equal(colourSpaceOf(file(NARROW), format), "srgb");
    // A damaged one doesn't stop the conversion.
    assert.equal(colourSpaceOf(file(WIDE.subarray(0, 150)), format), "srgb");
  });
}

void test("joins the parts of a JPEG's profile by their numbers", () => {
  const parts = [jpegPart(2, 2, WIDE.subarray(200)), jpegPart(1, 2, WIDE.subarray(0, 200))];
  assert.equal(colourSpaceOf(jpeg(...parts), "JPEG"), "display-p3");
});

void test("prefers the numbers in a PNG to its profile", () => {
  const numbers = (primaries: number) => pngChunk("cICP", [primaries, 13, 0, 1]);
  assert.equal(colourSpaceOf(png(numbers(12)), "PNG"), "display-p3");
  // BT.2020, as in HDR screenshots.
  assert.equal(colourSpaceOf(png(numbers(9)), "PNG"), "display-p3");
  assert.equal(colourSpaceOf(png(pngProfile(WIDE), numbers(1)), "PNG"), "srgb");
});

// As browsers do.
void test("goes by the profile if the numbers in a PNG name no colours", () => {
  // 2 means that they are unspecified, and the others have no meaning yet.
  for (const [primaries, transfer] of [[2, 2], [2, 13], [1, 2], [0, 13], [3, 13], [200, 13]] as const) {
    const numbers = pngChunk("cICP", [primaries, transfer, 0, 1]);
    assert.equal(colourSpaceOf(png(numbers, pngProfile(WIDE)), "PNG"), "display-p3");
    assert.equal(colourSpaceOf(png(numbers, pngProfile(NARROW)), "PNG"), "srgb");
    assert.equal(colourSpaceOf(png(numbers), "PNG"), "srgb");
  }
});

void test("reads the numbers of a HEIC", () => {
  assert.equal(colourSpaceOf(heif([nclx(12)]), "HEIC"), "display-p3");
  assert.equal(colourSpaceOf(heif([nclx(1)]), "HEIC"), "srgb");
});

void test("takes sRGB for images that name no colours", () => {
  for (const [name, format] of [
    ["rotated.jpg", "JPEG"], ["metadata.png", "PNG"], ["metadata.webp", "WEBP"],
    ["gradient.heic", "HEIC"], ["gradient-lzw.tif", "TIFF"], ["gradient.jxl", "JXL"],
  ] as const) {
    assert.equal(colourSpaceOf(fixture(name), format), "srgb", name);
  }
  for (const format of ["GIF", "BMP"] as const) assert.equal(colourSpaceOf(new Uint8Array(9), format), "srgb");
});
