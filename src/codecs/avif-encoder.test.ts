import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import decode, { init } from "@jsquash/avif/decode.js";
import { encodeAvif } from "./avif-encoder";
import type { RgbaImage } from "./codec-types";

// The decoder is only for checking the output, so it isn't bundled.
const initDecoder = init as unknown as (module: WebAssembly.Module) => Promise<void>;
const decoderReady = WebAssembly.compile(
  readFileSync("node_modules/@jsquash/avif/codec/dec/avif_dec.wasm")
).then(initDecoder);

async function decodeAvif(avif: Uint8Array): Promise<ImageData> {
  await decoderReady;
  const copy = avif.slice().buffer;
  const image = await decode(copy);
  assert.ok(image);
  return image;
}

// Alpha grows from 0 at the top left to 255 at the bottom right.
function gradient(width: number, height: number): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  const span = Math.max(1, width - 1 + height - 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = (x * 255) / Math.max(1, width - 1);
      data[offset + 1] = (y * 255) / Math.max(1, height - 1);
      data[offset + 2] = 128;
      data[offset + 3] = ((x + y) * 255) / span;
    }
  }
  return { data, width, height, colourSpace: "srgb" };
}

function noise(width: number, height: number): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 1;
  for (let index = 0; index < data.length; index++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    data[index] = index % 4 === 3 ? 255 : seed % 256;
  }
  return { data, width, height, colourSpace: "srgb" };
}

function ascii(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

function alphaAt(image: ImageData, x: number, y: number): number {
  return image.data[(y * image.width + x) * 4 + 3] ?? -1;
}

void test("writes an AVIF of the same size", async () => {
  const avif = await encodeAvif(gradient(64, 48), { quality: 80, speed: 8 });
  assert.equal(ascii(avif.subarray(4, 12)), "ftypavif");
  const decoded = await decodeAvif(avif);
  assert.deepEqual([decoded.width, decoded.height], [64, 48]);
});

void test("keeps transparency", async () => {
  const decoded = await decodeAvif(await encodeAvif(gradient(64, 48), { quality: 80, speed: 8 }));
  assert.ok(alphaAt(decoded, 0, 0) <= 8);
  assert.ok(alphaAt(decoded, 63, 47) >= 247);
});

for (const [width, height] of [
  [33, 17],
  [1, 1],
] as const) {
  void test(`encodes ${width}×${height}`, async () => {
    const decoded = await decodeAvif(
      await encodeAvif(gradient(width, height), { quality: 80, speed: 8 })
    );
    assert.deepEqual([decoded.width, decoded.height], [width, height]);
  });
}

void test("lower quality makes a smaller file", async () => {
  const image = noise(128, 128);
  const low = await encodeAvif(image, { quality: 30, speed: 8 });
  const high = await encodeAvif(image, { quality: 90, speed: 8 });
  assert.ok(low.length < high.length);
});

void test("names the colour space", async () => {
  for (const [colourSpace, primaries] of [["srgb", 1], ["display-p3", 12]] as const) {
    for (const alpha of [255, 128]) {
      const data = new Uint8ClampedArray(16 * 16 * 4).fill(alpha);
      const image = { data, width: 16, height: 16, colourSpace };
      const avif = await encodeAvif(image, { quality: 80, speed: 8 });
      const at = Buffer.from(avif).indexOf("colrnclx");
      assert.ok(at > 0);
      // The primaries, transfer 13, matrix 6, full range.
      assert.deepEqual([...avif.subarray(at + 8, at + 15)], [0, primaries, 0, 13, 0, 6, 0x80]);
    }
  }
});

// Growing again would copy all of it in WebKit.
void test("has enough memory from the start", async (context) => {
  const grow = context.mock.method(WebAssembly.Memory.prototype, "grow");
  await encodeAvif(noise(1024, 1024), { quality: 90, speed: 8 });
  assert.equal(grow.mock.callCount(), 1);
});

void test("says how large the image was if it can't be encoded", async () => {
  // AV1 allows sides up to 65,536 pixels.
  await assert.rejects(encodeAvif(gradient(1, 65_537), { quality: 80, speed: 8 }), {
    message: "can't encode 1×65537 pixels; a size limit in the settings may help",
  });
});
