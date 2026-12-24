import { strict as assert } from "node:assert";
import { test } from "node:test";
import { box, bytes, int32, zeros } from "../test-files";
import { findTopBox, itemContent } from "./boxes";

const short = (value: number) => int32(value).slice(2);

// Two items in two parts each, in the widths that each version of the box has.
void test("finds the content of an item in every version of its place", () => {
  for (const version of [0, 1, 2]) {
    const id = version < 2 ? short : int32;
    const place = (item: number, base: number) => [
      ...id(item),
      ...(version > 0 ? [0, 1] : []),
      ...[0, 0],
      ...int32(base),
      ...short(2),
      ...[[0, 3], [5, 2]].flatMap(([offset = 0, length = 0]) => [
        ...(version > 0 ? int32(7) : []), ...int32(offset), ...int32(length),
      ]),
    ];
    const file = (start: number) =>
      bytes(
        box(
          "meta",
          zeros(4),
          box(
            "iloc", [version, 0, 0, 0, 0x44, version > 0 ? 0x44 : 0x40],
            id(2), place(1, start), place(2, start + 10)
          ),
          box("idat", "abcdefghijklmnopqrst")
        )
      );
    // Version 0 counts from the start of the file.
    const data = file(version === 0 ? file(0).length - 20 : 0);
    const meta = findTopBox(data, "meta");
    assert.ok(meta);
    const read = (item: number) => {
      const content = itemContent(data, meta, item);
      return content && String.fromCharCode(...content);
    };
    assert.deepEqual([read(1), read(2), read(3)], ["abcfg", "klmpq", null], `version ${version}`);
  }
});
