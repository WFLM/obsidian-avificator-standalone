import { strict as assert } from "node:assert";
import { test } from "node:test";
import { multiFrameKind } from "./frames";
import { PNG_SIGNATURE, ascii, box, bytes, fixture, int32, pngChunk, zeros } from "../test-files";

const int16 = (value: number): number[] => [value >> 8, value & 255];
const hex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

const HEADER = pngChunk("IHDR", zeros(13));

void test("detects an animated PNG by its acTL chunk", () => {
  const animated = bytes(PNG_SIGNATURE, HEADER, pngChunk("acTL", zeros(8)), pngChunk("IDAT"));
  assert.equal(multiFrameKind(animated), "animated");
});

void test("treats a PNG without an acTL chunk before IDAT as still", () => {
  assert.equal(multiFrameKind(bytes(PNG_SIGNATURE, HEADER, pngChunk("IDAT"), pngChunk("IEND"))), null);
  assert.equal(multiFrameKind(bytes(PNG_SIGNATURE, HEADER, pngChunk("IDAT"), pngChunk("acTL"))), null);
});

// 2×2, with a global colour table, a comment, and a local colour table, whose
// bytes look like the start of another image.
const GIF_HEADER = bytes("GIF89a", [2, 0, 2, 0, 0x80, 0, 0], new Array<number>(6).fill(0x2c));
const GIF_COMMENT = bytes([0x21, 0xfe, 2, 0x2c, 0x2c, 0]);
const GIF_FRAME = bytes(
  [0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0x80], new Array<number>(6).fill(0x2c), [2, 2, 0x2c, 0x2c, 0]
);

void test("counts the images of a GIF", () => {
  const gif = (...frames: Uint8Array[]): Uint8Array =>
    bytes(GIF_HEADER, GIF_COMMENT, ...frames, [0x3b]);
  assert.equal(multiFrameKind(gif(GIF_FRAME)), null);
  assert.equal(multiFrameKind(gif(GIF_FRAME, GIF_COMMENT, GIF_FRAME)), "animated");
});

const riff = (...chunks: [string, number[]][]): Uint8Array => {
  const body = chunks.flatMap(([type, data]) => [
    ...ascii(type), ...int32(data.length).reverse(), ...data, ...zeros(data.length % 2),
  ]);
  return bytes("RIFF", int32(body.length + 4).reverse(), "WEBP", body);
};

void test("counts the frames of a WebP", () => {
  assert.equal(multiFrameKind(riff(["VP8 ", zeros(9)])), null);
  assert.equal(multiFrameKind(riff(["VP8X", zeros(10)], ["ICCP", zeros(5)], ["VP8 ", zeros(9)])), null);
  const animation: [string, number[]][] = [
    ["VP8X", [2, ...zeros(9)]], ["ANIM", zeros(6)], ["ANMF", zeros(17)],
  ];
  assert.equal(multiFrameKind(riff(...animation)), null);
  assert.equal(multiFrameKind(riff(...animation, ["ANMF", zeros(16)])), "animated");
});

// Directories one after another, each with a single tag; the last one points
// to `next`.
const tiff = (tags: [number, number][], next = 0): Uint8Array =>
  bytes(
    "MM", int16(42), int32(8),
    tags.flatMap(([tag, value], index) => [
      ...int16(1), ...int16(tag), ...int16(4), ...int32(1), ...int32(value),
      ...int32(index === tags.length - 1 ? next : 8 + 18 * (index + 1)),
    ])
  );
const WIDTH = 256;
const SUBFILE_TYPE = 254;

void test("counts the pages of a TIFF", () => {
  assert.equal(multiFrameKind(tiff([[WIDTH, 1]])), null);
  assert.equal(multiFrameKind(tiff([[WIDTH, 1], [WIDTH, 1]])), "pages");
  assert.equal(multiFrameKind(tiff([[SUBFILE_TYPE, 2], [SUBFILE_TYPE, 2]])), "pages");
  assert.equal(multiFrameKind(fixture("gradient-lzw.tif")), null);
  const little = bytes(
    "II", [42, 0, 8, 0, 0, 0],
    [0, 0, 14, 0, 0, 0],
    [0, 0, 0, 0, 0, 0]
  );
  assert.equal(multiFrameKind(little), "pages");
});

void test("doesn't take a TIFF's thumbnail or mask for a page", () => {
  assert.equal(multiFrameKind(tiff([[WIDTH, 1], [SUBFILE_TYPE, 1]])), null);
  assert.equal(multiFrameKind(tiff([[WIDTH, 1], [SUBFILE_TYPE, 4]])), null);
});

void test("follows a loop of TIFF directories only once", () => {
  assert.equal(multiFrameKind(tiff([[WIDTH, 1]], 8)), null);
  assert.equal(multiFrameKind(tiff([[WIDTH, 1], [WIDTH, 1]], 8)), "pages");
});

void test("doesn't take the parts of one HEIC image for several", () => {
  for (const name of ["gradient", "grid", "alpha", "premultiplied", "turned", "p3"]) {
    assert.equal(multiFrameKind(fixture(`${name}.heic`)), null, name);
  }
});

void test("tells a HEIC with several images", () => {
  assert.equal(multiFrameKind(fixture("two.heic")), "pages");
});

const VERSION_0 = zeros(4);

interface HeicParts {
  // Item number, type, and whether it is hidden.
  items: [number, string, boolean?][];
  // Kind of reference, from, to.
  references?: [string, number, number[]][];
  groups?: [string, number[]][];
}

// Item 1 is the main image.
const heic = ({ items, references = [], groups = [] }: HeicParts): Uint8Array =>
  bytes(
    box("ftyp", "heic", zeros(4), "mif1heic"),
    box(
      "meta",
      VERSION_0,
      box("pitm", VERSION_0, int16(1)),
      box(
        "iinf",
        VERSION_0,
        int16(items.length),
        ...items.map(([id, type, isHidden]) =>
          box("infe", [2, 0, 0, isHidden ? 1 : 0], int16(id), int16(0), type, [0])
        )
      ),
      box(
        "iref",
        VERSION_0,
        ...references.map(([type, from, to]) =>
          box(type, int16(from), int16(to.length), to.flatMap(int16))
        )
      ),
      box(
        "grpl",
        ...groups.map(([type, ids], index) =>
          box(type, VERSION_0, int32(100 + index), int32(ids.length), ids.flatMap(int32))
        )
      )
    )
  );

// As iPhones have stored photos since iOS 18: tiles, a thumbnail, a depth map,
// a gain map with tiles of its own, and an HDR version made from the image and
// the gain map.
const PHOTO: Required<HeicParts> = {
  items: [
    [1, "grid"], [2, "hvc1", true], [3, "hvc1", true], [4, "hvc1"], [5, "hvc1"],
    [6, "grid", true], [7, "hvc1"], [8, "tmap"], [9, "Exif"], [10, "mime"],
  ],
  references: [
    ["dimg", 1, [2, 3]], ["thmb", 4, [1]], ["auxl", 5, [1]], ["dimg", 6, [7]],
    ["dimg", 8, [1, 6]], ["cdsc", 9, [1]], ["cdsc", 10, [1]],
  ],
  groups: [["altr", [8, 1]]],
};

void test("doesn't take the parts of an iPhone photo for several images", () => {
  assert.equal(multiFrameKind(heic(PHOTO)), null);
});

void test("doesn't count hidden HEIC images", () => {
  assert.equal(multiFrameKind(heic({ items: [[1, "hvc1"], [2, "hvc1", true]] })), null);
});

void test("tells another image in an iPhone photo", () => {
  assert.equal(multiFrameKind(heic({ ...PHOTO, items: [...PHOTO.items, [11, "hvc1"]] })), "pages");
});

void test("doesn't count alternatives of the main HEIC image", () => {
  const items: HeicParts["items"] = [[1, "hvc1"], [2, "av01"]];
  assert.equal(multiFrameKind(heic({ items, groups: [["altr", [1, 2]]] })), null);
  assert.equal(multiFrameKind(heic({ items, groups: [["ster", [1, 2]]] })), "pages");
  assert.equal(multiFrameKind(heic({ items, groups: [["altr", [2, 3]]] })), "pages");
});

void test("tells a HEIC image sequence", () => {
  const still = heic({ items: [[1, "hvc1"]] });
  assert.equal(multiFrameKind(still), null);
  assert.equal(multiFrameKind(bytes(still, box("moov", zeros(8)))), "animated");
});

// Made with cjxl from an 8×8 GIF of two frames, and of one.
const ANIMATED_JXL = hex(
  "ff0a41040158130810a002000048004b188b15805dc0ff00e271b708000897bf3f0810a042000048004b188b15805dc0ff00227bb50800b88abf3f"
);
const ANIMATED_JXL_IN_BOXES = hex(
  "0000000c4a584c200d0a870a00000014667479706a786c20000000006a786c200000002d6a786c7000000000ff0a41040158130810a002000048004b188b15805dc0ff00e271b708000897bf3f000000266a786c70800000010810a042000048004b188b15805dc0ff00227bb50800b88abf3f"
);
const STILL_JXL = hex("ff0a41c04a0810100048004b188b15805dc0ff00e271b708000897bf3f");

void test("tells an animated JPEG XL", () => {
  assert.equal(multiFrameKind(ANIMATED_JXL), "animated");
  assert.equal(multiFrameKind(ANIMATED_JXL_IN_BOXES), "animated");
  assert.equal(multiFrameKind(STILL_JXL), null);
  assert.equal(multiFrameKind(fixture("gradient.jxl")), null);
});

void test("leaves other and damaged files to the decoders", () => {
  assert.equal(multiFrameKind(new Uint8Array(0)), null);
  assert.equal(multiFrameKind(fixture("rotated.jpg")), null);
  assert.equal(multiFrameKind(bytes("BM", zeros(60))), null);
  const samples = [
    bytes(PNG_SIGNATURE, HEADER), GIF_HEADER, riff(["VP8X", zeros(10)]), tiff([[WIDTH, 1]]),
    heic(PHOTO), ANIMATED_JXL_IN_BOXES, ANIMATED_JXL,
  ];
  for (const sample of samples) {
    for (let length = 0; length < sample.length; length++) {
      assert.doesNotThrow(() => multiFrameKind(sample.subarray(0, length)));
    }
  }
});

// Each says it refers to many images, but the file isn't long enough for them.
void test("isn't slowed down by references that aren't there", () => {
  const references = Array.from({ length: 4000 }, () => box("cdsc", [0, 2, 0xff, 0xff]));
  const meta = box(
    "meta", zeros(4), box("pitm", zeros(4), [0, 1]), box("iref", zeros(4), ...references)
  );
  const start = performance.now();
  assert.equal(multiFrameKind(bytes(box("ftyp", "heic", zeros(4), "heic"), meta)), null);
  assert.ok(performance.now() - start < 1000);
});
