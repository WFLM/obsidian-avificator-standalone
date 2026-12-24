import { strict as assert } from "node:assert";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { unpackDeflate, unpackLzw, unpackPackBits } from "./tiff-unpack";

// Writes LZW codes of the given widths, highest bit first.
function bits(...codes: [value: number, width: number][]): Uint8Array {
  const text = codes.map(([value, width]) => value.toString(2).padStart(width, "0")).join("");
  const bytes = text.match(/.{1,8}/g) ?? [];
  return new Uint8Array(bytes.map((byte) => parseInt(byte.padEnd(8, "0"), 2)));
}

const CLEAR = 256;
const END = 257;

void test("unpacks LZW, including a code that names itself", () => {
  // 7, then 258 before it exists: 7 7; then 258 again.
  const data = bits([CLEAR, 9], [7, 9], [258, 9], [258, 9], [END, 9]);
  assert.deepEqual([...unpackLzw(data, 5)], [7, 7, 7, 7, 7]);
});

void test("stops LZW at the expected size, and at damage", () => {
  const data = bits([CLEAR, 9], [7, 9], [258, 9], [258, 9], [END, 9]);
  assert.equal(unpackLzw(data, 3).length, 3);
  assert.equal(unpackLzw(data.subarray(0, 3), 5).length, 1);
  assert.throws(() => unpackLzw(bits([CLEAR, 9], [7, 9], [400, 9]), 5), /damaged/);
  assert.throws(() => unpackLzw(bits([CLEAR, 9], [300, 9]), 5), /damaged/);
});

void test("unpacks PackBits", () => {
  const data = new Uint8Array([2, 1, 2, 3, 0x80, 0xfe, 9]);
  assert.deepEqual([...unpackPackBits(data, 6)], [1, 2, 3, 9, 9, 9]);
  assert.equal(unpackPackBits(data, 4).length, 4);
  assert.equal(unpackPackBits(data.subarray(0, 2), 6).length, 1);
});

void test("unpacks Deflate up to the expected size", () => {
  const data = new Uint8Array(deflateSync(new Uint8Array(1000).fill(5)));
  assert.deepEqual(unpackDeflate(data, 1000), new Uint8Array(1000).fill(5));
  assert.equal(unpackDeflate(data, 10).length, 10);
  assert.equal(unpackDeflate(data, 2000).length, 1000);
});

void test("keeps reading LZW when the table is full", () => {
  // Some writers go on with a full table instead of clearing it.
  const codes: [number, number][] = [[CLEAR, 9]];
  const expected: number[] = [];
  let next = 257;
  for (let index = 0; index < 5000; index++) {
    const width = next + 1 >= 2048 ? 12 : next + 1 >= 1024 ? 11 : next + 1 >= 512 ? 10 : 9;
    codes.push([index % 251, width]);
    expected.push(index % 251);
    if (next < 4095) next++;
  }
  assert.deepEqual([...unpackLzw(bits(...codes), 5000)], expected);
});
