import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { RgbaImage } from "./codec-types";
import { applyOrientation } from "./orientation";

// A 2×3 image; every pixel is its number in all channels:
//   1 2
//   3 4
//   5 6
function stored(): RgbaImage {
  const data = new Uint8ClampedArray([1, 2, 3, 4, 5, 6].flatMap((pixel) => [pixel, pixel, pixel, pixel]));
  return { data, width: 2, height: 3, colourSpace: "display-p3" };
}

// The rows from top to bottom, as the EXIF standard defines them.
const CASES: [number, number[][]][] = [
  [1, [[1, 2], [3, 4], [5, 6]]],
  [2, [[2, 1], [4, 3], [6, 5]]],
  [3, [[6, 5], [4, 3], [2, 1]]],
  [4, [[5, 6], [3, 4], [1, 2]]],
  [5, [[1, 3, 5], [2, 4, 6]]],
  [6, [[5, 3, 1], [6, 4, 2]]],
  [7, [[6, 4, 2], [5, 3, 1]]],
  [8, [[2, 4, 6], [1, 3, 5]]],
  [0, [[1, 2], [3, 4], [5, 6]]],
  [9, [[1, 2], [3, 4], [5, 6]]],
];

for (const [orientation, rows] of CASES) {
  void test(`orientation ${orientation}`, () => {
    const { data, width, height, colourSpace } = applyOrientation(stored(), orientation);
    assert.equal(colourSpace, "display-p3");
    assert.deepEqual([width, height], [rows[0]?.length, rows.length]);
    assert.deepEqual([...data], rows.flat().flatMap((pixel) => [pixel, pixel, pixel, pixel]));
  });
}
