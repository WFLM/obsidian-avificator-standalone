// Builds colour profiles for the tests.
import { ascii, int32 } from "../test-files";

export const fixed = (value: number) => int32(Math.round(value * 65536));

type Curve = number[];
export const gamma = (value: number): Curve => [
  ...ascii("curv"), 0, 0, 0, 0, ...int32(1), Math.floor(value), Math.round((value % 1) * 256), 0, 0,
];

// A profile with only what the conversion reads.
function profile(space: string, connection: string, tags: [string, number[]][]): Uint8Array {
  const header = new Array<number>(128).fill(0);
  header.splice(16, 8, ...ascii(space), ...ascii(connection));
  header.splice(36, 4, ...ascii("acsp"));
  const table: number[] = [];
  const body: number[] = [];
  const bodyStart = 128 + 4 + tags.length * 12;
  for (const [name, content] of tags) {
    table.push(...ascii(name), ...int32(bodyStart + body.length), ...int32(content.length));
    body.push(...content);
  }
  return new Uint8Array([...header, ...int32(tags.length), ...table, ...body]);
}

export function rgbProfile(colorants: number[][], curve: Curve, space = "RGB "): Uint8Array {
  const xyz = (values: number[] = []) => [...ascii("XYZ "), 0, 0, 0, 0, ...values.flatMap(fixed)];
  return profile(space, "XYZ ", [
    ["rXYZ", xyz(colorants[0])],
    ["gXYZ", xyz(colorants[1])],
    ["bXYZ", xyz(colorants[2])],
    ["rTRC", curve],
    ["gTRC", curve],
    ["bTRC", curve],
  ]);
}

export function grayProfile(curve: Curve, connection = "XYZ "): Uint8Array {
  return profile("GRAY", connection, [["kTRC", curve]]);
}

export const ADOBE_RGB = [
  [0.60974, 0.31111, 0.01947],
  [0.20528, 0.62567, 0.06087],
  [0.14919, 0.06322, 0.74457],
];
export const P3 = [
  [0.51512, 0.2412, -0.00105],
  [0.29198, 0.69225, 0.04189],
  [0.1571, 0.06657, 0.78407],
];
export const PRO_PHOTO = [
  [0.7977, 0.288, 0],
  [0.1352, 0.7119, 0],
  [0.0313, 0.0001, 0.8249],
];
export const SRGB = [
  [0.43607, 0.22249, 0.01392],
  [0.38515, 0.71687, 0.09708],
  [0.14307, 0.06061, 0.7141],
];
