import { strict as assert } from "node:assert";
import { test } from "node:test";
import { unpackFax } from "./tiff-fax";

function bytes(bits: string): Uint8Array {
  const text = bits.replaceAll(" ", "");
  return new Uint8Array((text.match(/.{1,8}/g) ?? []).map((byte) => parseInt(byte.padEnd(8, "0"), 2)));
}

const EOL = "000000000001";
// 8 pixels: 2 white, 3 black, 3 white.
const ROW = "0111 10 1000";
const PIXELS = 0b00111000;
const G4 = { scheme: 4, twoDimensional: false, reversedBits: false } as const;
const G3 = { ...G4, scheme: 3 } as const;
const RLE = { ...G4, scheme: 2 } as const;

void test("unpacks Group 4", () => {
  // Horizontal 2+3, then vertical 0 to the end; then the same row again.
  const data = bytes(`001 0111 10 1  1 1 1  ${EOL} ${EOL}`);
  assert.deepEqual([...unpackFax(data, 8, 2, G4)], [PIXELS, PIXELS]);
});

void test("unpacks Group 4 moves and passes", () => {
  // Black moves one right at its start and one left at its end; then a row
  // passes over it and is white.
  const data = bytes("001 0111 10 1  011 010 1  0001 1");
  assert.deepEqual([...unpackFax(data, 8, 3, G4)], [PIXELS, 0b00010000, 0]);
});

void test("unpacks Group 3 in one and two dimensions, with fill bits", () => {
  assert.deepEqual([...unpackFax(bytes(`${EOL} ${ROW} 0000 ${EOL} ${ROW}`), 8, 2, G3)], [PIXELS, PIXELS]);
  const mixed = bytes(`${EOL} 1 ${ROW} ${EOL} 0 1 1 1`);
  assert.deepEqual([...unpackFax(mixed, 8, 2, { ...G3, twoDimensional: true })], [PIXELS, PIXELS]);
});

void test("unpacks rows that start at whole bytes", () => {
  assert.deepEqual([...unpackFax(bytes(`${ROW} 000000 ${ROW}`), 8, 2, RLE)], [PIXELS, PIXELS]);
});

void test("reads bits stored in reverse", () => {
  const reversed = bytes(ROW).map((byte) => parseInt(byte.toString(2).padStart(8, "0").split("").reverse().join(""), 2));
  assert.deepEqual([...unpackFax(reversed, 8, 1, { ...RLE, reversedBits: true })], [PIXELS]);
});

void test("rejects missing rows and damage", () => {
  const g4 = `001 0111 10 1  ${EOL} ${EOL}`;
  assert.throws(() => unpackFax(bytes(g4), 8, 2, G4), /damaged/);
  assert.throws(() => unpackFax(bytes("001 0111 10 1"), 8, 9, G4), /damaged/);
  assert.throws(() => unpackFax(bytes(`${EOL} ${ROW} ${EOL}`), 8, 2, G3), /damaged/);
  // 64 white pixels in a row of 8.
  assert.throws(() => unpackFax(bytes("11011 00110101"), 8, 1, RLE), /damaged/);
  assert.throws(() => unpackFax(new Uint8Array(0), 8, 1, G4), /damaged/);
});
