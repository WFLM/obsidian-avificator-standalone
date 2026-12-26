import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BuiltinFormat, RgbaImage } from "../codecs/codec-types";
import type { ConvertibleFormat } from "./formats";
import { UnreadableImageError, readPixels, type PixelSources } from "./read-pixels";
import { box, bytes, fixture, heif, nclx } from "../test-files";

const HEIC = fixture("gradient.heic");
const PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, ...Array.from("IEND", (char) => char.charCodeAt(0)), 0, 0, 0, 0,
]);

const NATIVE: RgbaImage = { data: new Uint8ClampedArray(4), width: 1, height: 1, colourSpace: "srgb" };
const BUILTIN: RgbaImage = { data: new Uint8ClampedArray(4).fill(9), width: 1, height: 1, colourSpace: "srgb" };

const unreadable = async (): Promise<RgbaImage> => {
  throw new Error("The source image could not be decoded.");
};

function sources(native: () => Promise<RgbaImage>) {
  const calls = { native: [] as ConvertibleFormat[], builtin: [] as BuiltinFormat[] };
  const result: PixelSources = {
    native: (_data, format) => {
      calls.native.push(format);
      return native();
    },
    builtin: async (format) => {
      calls.builtin.push(format);
      return BUILTIN;
    },
  };
  return { sources: result, calls };
}

void test("uses the system when it reads the image", async () => {
  const { sources: s, calls } = sources(async () => NATIVE);
  assert.equal(await readPixels(HEIC, "HEIC", s), NATIVE);
  assert.deepEqual([calls.native, calls.builtin], [["HEIC"], []]);
});

void test("falls back to the built-in decoder", async () => {
  const { sources: s, calls } = sources(unreadable);
  assert.equal(await readPixels(HEIC, "HEIC", s), BUILTIN);
  assert.deepEqual([calls.native, calls.builtin], [["HEIC"], ["HEIC"]]);
});

void test("rejects a web format the system can't read, with the reason", async () => {
  const { sources: s, calls } = sources(unreadable);
  await assert.rejects(readPixels(PNG, "PNG", s), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.equal(error.message, "the image can't be read");
    assert.match(String(error.cause), /could not be decoded/);
    return true;
  });
  assert.deepEqual(calls.builtin, []);
});

void test("keeps the system's reason when the built-in decoder fails too", async () => {
  const { sources: s } = sources(unreadable);
  s.builtin = async () => {
    throw new Error("HEIC decoding failed");
  };
  await assert.rejects(readPixels(HEIC, "HEIC", s), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.equal(error.message, "HEIC decoding failed");
    assert.match(String(error.cause), /could not be decoded/);
    return true;
  });
});

void test("doesn't decode a file that is cut off", async () => {
  const { sources: s, calls } = sources(async () => NATIVE);
  await assert.rejects(readPixels(HEIC.subarray(0, HEIC.length - 1), "HEIC", s), /the file is cut off/);
  assert.deepEqual([calls.native, calls.builtin], [[], []]);
});

// What the system makes of it may differ from the image.
void test("doesn't decode a kind the bundled decoder can't convert", async () => {
  const { sources: s, calls } = sources(async () => NATIVE);
  const data = bytes(heif([nclx(9, 16)]), box("mdat"));
  await assert.rejects(readPixels(data, "HEIC", s), (error: Error) => {
    assert.ok(error instanceof UnreadableImageError);
    assert.match(error.message, /HDR/);
    return true;
  });
  assert.deepEqual([calls.native, calls.builtin], [[], []]);
});

// The system may draw the part that is there and report no error.
void test("uses only the built-in decoder if the file doesn't tell where it ends", async () => {
  const { sources: s, calls } = sources(async () => NATIVE);
  assert.equal(await readPixels(new Uint8Array([0xff, 0x0a, 1]), "JXL", s), BUILTIN);
  assert.deepEqual([calls.native, calls.builtin], [[], ["JXL"]]);
});
