import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import decode, { init } from "@jsquash/avif/decode.js";
import { encodeAvif } from "../codecs/avif-encoder";
import { box, bytes, zeros } from "../test-files";
import { addMetadata } from "./avif-metadata";
import { childBoxes, findTopBox, itemReferences, primaryColourBoxes } from "./boxes";
import { readMetadata } from "./metadata";

const EXIF = bytes("MM\0*", [0, 0, 0, 8], [0, 1], [1, 0x12, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0], zeros(4));
const XMP = bytes("<x:xmpmeta/>");

const decoderReady = WebAssembly.compile(
  readFileSync("node_modules/@jsquash/avif/codec/dec/avif_dec.wasm")
).then(init as unknown as (module: WebAssembly.Module) => Promise<void>);

async function pixels(avif: Uint8Array) {
  await decoderReady;
  const image = await decode(avif.slice().buffer);
  assert.ok(image);
  return { width: image.width, height: image.height, data: Buffer.from(image.data.buffer) };
}

async function encode(alpha: number) {
  const data = new Uint8ClampedArray(40 * 30 * 4).map((_, index) =>
    index % 4 === 3 ? alpha : (index * 7) % 256
  );
  return await encodeAvif({ data, width: 40, height: 30, colourSpace: "srgb" }, { quality: 80, speed: 8 });
}

for (const [kind, alpha] of [
  ["an opaque", 255],
  // Stored as a second image in the file.
  ["a transparent", 100],
] as const) {
  void test(`adds metadata to ${kind} image without changing it`, async () => {
    const avif = await encode(alpha);
    const before = avif.slice();
    for (const metadata of [
      { exif: EXIF, xmp: XMP },
      { exif: EXIF, xmp: null },
      { exif: null, xmp: XMP },
    ]) {
      const tagged = addMetadata(avif, metadata);
      assert.deepEqual(avif, before);
      // HEIC and AVIF files have the same structure.
      assert.deepEqual(await readMetadata(tagged, "HEIC"), { ...metadata, turn: 1 });
      const references = (file: Uint8Array) => {
        const meta = findTopBox(file, "meta");
        assert.ok(meta);
        return itemReferences(file, meta);
      };
      const first = alpha === 255 ? 2 : 3;
      assert.deepEqual(references(tagged), [
        ...references(avif),
        { type: "cdsc", from: first, to: [1] },
        ...(metadata.exif && metadata.xmp ? [{ type: "cdsc", from: first + 1, to: [1] }] : []),
      ]);
      assert.deepEqual(await pixels(tagged), await pixels(avif));
      assert.deepEqual(primaryColourBoxes(tagged), primaryColourBoxes(avif));
      const top = [...childBoxes(tagged, 0, tagged.length)];
      assert.deepEqual(top.map(({ type }) => type), ["ftyp", "meta", "mdat"]);
      assert.equal(top.at(-1)?.end, tagged.length);
    }
  });
}

void test("returns the same file if there is nothing to add", async () => {
  const avif = await encode(255);
  assert.equal(addMetadata(avif, { exif: null, xmp: null }), avif);
  // An item of length 0 would mean the whole file.
  assert.equal(addMetadata(avif, { exif: null, xmp: new Uint8Array() }), avif);
  assert.deepEqual(
    addMetadata(avif, { exif: EXIF, xmp: new Uint8Array() }),
    addMetadata(avif, { exif: EXIF, xmp: null })
  );
});

void test("reports a file it can't add to", async () => {
  const avif = await encode(255);
  const mdat = findTopBox(avif, "mdat");
  assert.ok(mdat);
  for (const broken of [
    bytes("no AVIF"),
    avif.slice(0, mdat.start - 8),
    bytes(avif, box("free", zeros(4))),
  ]) {
    assert.throws(() => addMetadata(broken, { exif: EXIF, xmp: null }), /metadata/);
  }
});
