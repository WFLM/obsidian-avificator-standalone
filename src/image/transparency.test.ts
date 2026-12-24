import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PNG_SIGNATURE, bytes, fixture, pngChunk, zeros } from "../test-files";
import { isAlwaysOpaque } from "./transparency";

function png(colourType: number, ...chunks: string[]): Uint8Array {
  return bytes(
    PNG_SIGNATURE,
    pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, colourType, 0, 0, 0]),
    ...chunks.map((type) => pngChunk(type, [1, 2, 3]))
  );
}

void test("tells PNG images that can't be transparent", () => {
  assert.equal(isAlwaysOpaque(png(2, "IDAT"), "PNG"), true);
  assert.equal(isAlwaysOpaque(png(0, "gAMA", "IDAT"), "PNG"), true);
  assert.equal(isAlwaysOpaque(png(3, "PLTE", "tRNS", "IDAT"), "PNG"), false);
  assert.equal(isAlwaysOpaque(png(4, "IDAT"), "PNG"), false);
  assert.equal(isAlwaysOpaque(png(6, "IDAT"), "PNG"), false);
  // Broken before the pixels.
  assert.equal(isAlwaysOpaque(png(2), "PNG"), false);
  assert.equal(isAlwaysOpaque(new Uint8Array(1), "PNG"), false);
});

void test("tells BMP images that can't be transparent", () => {
  const bmp = (bits: number, compression: number) =>
    bytes("BM", zeros(26), [bits, 0, compression, 0, 0, 0]);
  assert.equal(isAlwaysOpaque(bmp(24, 0), "BMP"), true);
  assert.equal(isAlwaysOpaque(bmp(32, 0), "BMP"), false);
  // Compressed ones may skip pixels.
  assert.equal(isAlwaysOpaque(bmp(8, 1), "BMP"), false);
  assert.equal(isAlwaysOpaque(new Uint8Array(2), "BMP"), false);
});

void test("tells HEIC images that can't be transparent", () => {
  assert.equal(isAlwaysOpaque(fixture("gradient.heic"), "HEIC"), true);
  assert.equal(isAlwaysOpaque(fixture("grid.heic"), "HEIC"), true);
  assert.equal(isAlwaysOpaque(fixture("alpha.heic"), "HEIC"), false);
  assert.equal(isAlwaysOpaque(fixture("premultiplied.heic"), "HEIC"), false);
  assert.equal(isAlwaysOpaque(new Uint8Array(1), "HEIC"), false);
});

void test("tells WEBP images that can't be transparent", () => {
  const webp = (chunk: string, flags = 0) =>
    bytes("RIFF", zeros(4), "WEBP", chunk, zeros(4), [flags], zeros(9));
  assert.equal(isAlwaysOpaque(webp("VP8 "), "WEBP"), true);
  assert.equal(isAlwaysOpaque(webp("VP8X"), "WEBP"), true);
  // With transparency, and animated.
  assert.equal(isAlwaysOpaque(webp("VP8X", 0x10), "WEBP"), false);
  assert.equal(isAlwaysOpaque(webp("VP8X", 0x02), "WEBP"), false);
  // Lossless ones may have it without saying so.
  assert.equal(isAlwaysOpaque(webp("VP8L"), "WEBP"), false);
  assert.equal(isAlwaysOpaque(new Uint8Array(1), "WEBP"), false);
});

void test("JPEG images are never transparent, and others may be", () => {
  assert.equal(isAlwaysOpaque(new Uint8Array(1), "JPEG"), true);
  assert.equal(isAlwaysOpaque(new Uint8Array(1), "GIF"), false);
});
