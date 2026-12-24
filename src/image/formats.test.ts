import { strict as assert } from "node:assert";
import { test } from "node:test";
import { canConvert, detectFormat, formatForExtension } from "./formats";
import { bytes, fixture } from "../test-files";

void test("maps file extensions to image formats", () => {
  assert.equal(formatForExtension("png"), "PNG");
  assert.equal(formatForExtension("JPG"), "JPEG");
  assert.equal(formatForExtension("jpeg"), "JPEG");
  assert.equal(formatForExtension("jfif"), "JPEG");
  assert.equal(formatForExtension("heif"), "HEIC");
  assert.equal(formatForExtension("tif"), "TIFF");
  assert.equal(formatForExtension("jxl"), "JXL");
  assert.equal(formatForExtension("svg"), null);
  assert.equal(formatForExtension("AVIF"), "AVIF");
});

void test("doesn't convert AVIF to AVIF", () => {
  assert.equal(canConvert("AVIF"), false);
  assert.equal(canConvert("PNG"), true);
  assert.equal(canConvert("HEIC"), true);
});

void test("tells the format by the content", () => {
  const text = (value: string): Uint8Array => bytes(value.padEnd(16, "\0"));
  assert.equal(detectFormat(text("\x89PNG\r\n\x1a\n")), "PNG");
  assert.equal(detectFormat(fixture("rotated.jpg")), "JPEG");
  assert.equal(detectFormat(text("RIFF\0\0\0\0WEBP")), "WEBP");
  assert.equal(detectFormat(text("RIFF\0\0\0\0WAVE")), null);
  assert.equal(detectFormat(fixture("gradient.heic")), "HEIC");
  assert.equal(detectFormat(text("\0\0\0\x18ftypmif1")), "HEIC");
  assert.equal(detectFormat(text("\0\0\0\x18ftypavif")), "AVIF");
  assert.equal(detectFormat(text("\0\0\0\x18ftypavis")), "AVIF");
  assert.equal(detectFormat(text("\0\0\0\x18ftypisom")), null);
  assert.equal(detectFormat(text("GIF87a")), "GIF");
  assert.equal(detectFormat(text("BM")), "BMP");
  assert.equal(detectFormat(fixture("gradient-lzw.tif")), "TIFF");
  assert.equal(detectFormat(text("MM\0*")), "TIFF");
  assert.equal(detectFormat(fixture("gradient.jxl")), "JXL");
  assert.equal(detectFormat(text("\0\0\0\x0cJXL \r\n\x87\n")), "JXL");
  assert.equal(detectFormat(text("<html>")), null);
  assert.equal(detectFormat(new Uint8Array(0)), null);
});

// Encoders may name the general brand first and AVIF only in the list.
void test("tells AVIF from HEIC by all of its brands", () => {
  const file = (...brands: string[]): Uint8Array => {
    const size = 16 + 4 * (brands.length - 1);
    const text = `\0\0\0${String.fromCharCode(size)}ftyp${brands[0]}\0\0\0\0${brands.slice(1).join("")}`;
    return bytes(`${text}avif`);
  };
  assert.equal(detectFormat(file("mif1", "mif1", "avif")), "AVIF");
  assert.equal(detectFormat(file("mif1", "mif1", "heic")), "HEIC");
});
