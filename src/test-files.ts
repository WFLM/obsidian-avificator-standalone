// Reads and builds image files for the tests.
import { readFileSync } from "node:fs";

export const fixture = (name: string) => new Uint8Array(readFileSync(`fixtures/${name}`));

export const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
export const int32 = (value: number) => [24, 16, 8, 0].map((shift) => (value >> shift) & 255);
export const zeros = (count: number) => new Array<number>(count).fill(0);

type Part = string | number[] | Uint8Array;
export const bytes = (...parts: Part[]) =>
  new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? ascii(part) : [...part])));

export const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";
// Length, type, data, and checksum.
export const pngChunk = (type: string, data = zeros(0)) =>
  bytes(int32(data.length), type, data, zeros(4));
export const png = (...chunks: Uint8Array[]) =>
  bytes(PNG_SIGNATURE, pngChunk("IHDR", zeros(13)), ...chunks, pngChunk("IEND"));

export const segment = (marker: number, ...content: Part[]) => {
  const data = bytes(...content);
  return bytes([0xff, marker], int32(data.length + 2).slice(2), data);
};
export const jpeg = (...segments: Uint8Array[]) =>
  bytes([0xff, 0xd8], ...segments, [0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]);

// A WebP.
export const riff = (...chunks: [string, number[]][]) => {
  const body = chunks.flatMap(([type, data]) => [
    ...ascii(type), ...int32(data.length).reverse(), ...data, ...zeros(data.length % 2),
  ]);
  return bytes("RIFF", int32(body.length + 4).reverse(), "WEBP", body);
};

export const box = (type: string, ...content: Part[]) => {
  const data = bytes(...content);
  return bytes(int32(data.length + 8), type, data);
};

// A colour box of a HEIC, with a profile or with numbers.
export const colr = (kind: string, content: number[] | Uint8Array) => box("colr", kind, content);
export const nclx = (primaries: number, transfer = 13) =>
  colr("nclx", [0, primaries, 0, transfer, 0, 6, 0x80]);

// A file whose image 1 is the primary one. Each image has the colour boxes
// listed for it by their numbers, counted from 1.
export function heif(
  boxes: Uint8Array[],
  images: number[][] = [boxes.map((_, index) => index + 1)]
): Uint8Array<ArrayBuffer> {
  const links = images.flatMap((numbers, index) => [0, index + 1, numbers.length, ...numbers]);
  return box(
    "meta",
    [0, 0, 0, 0],
    box("pitm", [0, 0, 0, 0, 0, 1]),
    box("iprp", box("ipco", ...boxes), box("ipma", [0, 0, 0, 0], int32(images.length), links))
  );
}
