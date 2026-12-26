import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DISPLAY_P3, colourConverter, colourSpaceFor, convertColours, readProfile } from "./icc";
import { ascii, int32 } from "../test-files";
import { ADOBE_RGB, P3, PRO_PHOTO, SRGB, fixed, gamma, grayProfile, rgbProfile } from "./test-profiles";

const SRGB_FORMULA = [
  ...ascii("para"), 0, 0, 0, 0, 0, 3, 0, 0,
  ...[2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045].flatMap(fixed),
];

function converted(profile: Uint8Array | typeof DISPLAY_P3, ...pixel: number[]): number[] {
  const parsed = profile instanceof Uint8Array ? readProfile(profile, false) : profile;
  assert.ok(parsed);
  const data = new Uint8ClampedArray(pixel);
  convertColours(data, parsed);
  return [...data];
}

function assertNear(actual: number[], expected: number[]): void {
  assert.ok(
    actual.every((value, index) => Math.abs(value - (expected[index] ?? -9)) <= 1),
    `${actual.join()} is not ${expected.join()}`
  );
}

// Expected values are from ImageMagick with LittleCMS.
void test("converts Adobe RGB to Display P3", () => {
  const profile = rgbProfile(ADOBE_RGB, gamma(2.19921875));
  assertNear(converted(profile, 100, 150, 100, 7), [89, 150, 102, 7]);
  assertNear(converted(profile, 200, 120, 60, 255), [210, 126, 68, 255]);
});

void test("converts ProPhoto to Display P3", () => {
  const profile = rgbProfile(PRO_PHOTO, gamma(1.8));
  assertNear(converted(profile, 100, 150, 100, 255), [93, 173, 115, 255]);
  assertNear(converted(profile, 128, 128, 128, 255), [146, 146, 146, 255]);
});

void test("leaves Display P3 as it is", () => {
  const pixels = [255, 0, 0, 255, 200, 100, 50, 9, 3, 250, 7, 255];
  assert.deepEqual(converted(DISPLAY_P3, ...pixels), pixels);
  assert.deepEqual(converted(rgbProfile(P3, SRGB_FORMULA), ...pixels), pixels);
});

void test("takes Display P3 only for colours that sRGB doesn't have", () => {
  const spaceOf = (colorants: number[][]) =>
    colourSpaceFor(readProfile(rgbProfile(colorants, gamma(2.2)), false));
  for (const colorants of [P3, ADOBE_RGB, PRO_PHOTO]) assert.equal(spaceOf(colorants), "display-p3");
  assert.equal(spaceOf(SRGB), "srgb");
  // An ordinary screen, not quite sRGB.
  assert.equal(
    spaceOf([[0.4486, 0.2289, 0.0143], [0.3726, 0.7105, 0.0961], [0.143, 0.0606, 0.7145]]),
    "srgb"
  );
  assert.equal(colourSpaceFor(readProfile(grayProfile(gamma(1)), true)), "srgb");
  assert.equal(colourSpaceFor(null), "srgb");
});

void test("reads curves given as tables and as formulas", () => {
  const table = [...ascii("curv"), 0, 0, 0, 0, ...int32(3), 0, 0, 0x40, 0, 0xff, 0xff];
  // Halfway through the table: a quarter of the light.
  assertNear(converted(rgbProfile(SRGB, table), 128, 128, 128, 255), [137, 137, 137, 255]);
  assertNear(converted(rgbProfile(ADOBE_RGB, SRGB_FORMULA), 90, 90, 90, 255), [90, 90, 90, 255]);
});

void test("needs no conversion for sRGB", () => {
  assert.equal(readProfile(rgbProfile(SRGB, SRGB_FORMULA), false), null);
});

void test("rejects profiles it can't use", () => {
  const rejects = (profile: Uint8Array, isGray = false) =>
    assert.throws(() => readProfile(profile, isGray), /colour profile/);
  rejects(new Uint8Array(200));
  rejects(rgbProfile(SRGB, gamma(2.2), "CMYK"));
  const profile = rgbProfile(ADOBE_RGB, gamma(2.2));
  for (let length = 0; length < profile.length; length += 7) rejects(profile.subarray(0, length));
  // Colorants that don't add up to white.
  rejects(rgbProfile([[1, 1, 1], [1, 1, 1], [1, 1, 1]], gamma(2.2)));
  // Lookup tables lead to Lab.
  const table = rgbProfile(ADOBE_RGB, gamma(2.2));
  table.set(ascii("Lab "), 20);
  rejects(table);
  // A gray profile says nothing about colours.
  rejects(grayProfile(gamma(1)));
});

void test("applies a formula only where it holds", () => {
  // Black up to -b/a = 0.2, then ((v - 0.2) / 0.8) to the power of 2.
  const formula = [...ascii("para"), 0, 0, 0, 0, 0, 1, 0, 0, ...[2, 1.25, -0.25].flatMap(fixed)];
  const profile = rgbProfile(SRGB, formula);
  assert.deepEqual(converted(profile, 40, 40, 40, 255), [0, 0, 0, 255]);
  // (0.6 - 0.2) / 0.8 = 0.5, so a quarter of the light.
  assertNear(converted(profile, 153, 153, 153, 255), [137, 137, 137, 255]);
});

void test("reads gray profiles", () => {
  const profile = readProfile(grayProfile(gamma(1)), true);
  assert.ok(profile);
  const data = new Uint8ClampedArray([55, 55, 55, 9]);
  convertColours(data, profile);
  // 55 / 255 of the light.
  assertNear([...data], [128, 128, 128, 9]);

  // Half the lightness, not half the light.
  const lightness = readProfile(grayProfile(gamma(1), "Lab "), true);
  assert.ok(lightness);
  const half = new Uint8ClampedArray([128, 128, 128, 255]);
  convertColours(half, lightness);
  assertNear([...half], [119, 119, 119, 255]);

  // Gray images may have a profile for colours.
  assert.ok(readProfile(rgbProfile(ADOBE_RGB, gamma(1)), true));
});

void test("converts 16-bit samples without losing shades", () => {
  const profile = readProfile(rgbProfile(SRGB, gamma(1)), false);
  assert.ok(profile);
  const target = new Uint8ClampedArray(8);
  // Between 0 and 257, the first two shades of 8 bits.
  colourConverter(profile, 65535)(new Uint16Array([128, 128, 128, 32896]), target, 4);
  assertNear([...target], [0, 0, 0, 0, 6, 6, 6, 128]);
});
