import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CodecRequest, CodecResponse } from "./codec-protocol";
import { handleRequest, serve, type WorkerScope } from "./codec-worker";
import { fixture } from "../test-files";

void test("encodes and hands over the AVIF bytes", async () => {
  const data = new Uint8ClampedArray(8 * 8 * 4).fill(255);
  const { response, transfer } = await handleRequest({
    op: "encode",
    image: { data, width: 8, height: 8, colourSpace: "srgb" },
    options: { quality: 80, speed: 8 },
  });
  assert.ok(response.ok && "avif" in response.result);
  assert.deepEqual(transfer, [response.result.avif.buffer]);
});

void test("reports a broken file and keeps working", async () => {
  const heic = fixture("gradient.heic");
  const broken = await handleRequest({ op: "decode", format: "HEIC", data: heic.slice(0, 300) });
  assert.equal(broken.response.ok, false);

  const { response, transfer } = await handleRequest({ op: "decode", format: "HEIC", data: heic });
  assert.ok(response.ok && "image" in response.result);
  assert.equal(response.result.image.width, 64);
  assert.deepEqual(transfer, [response.result.image.data.buffer]);
});

void test("decodes JPEG XL and TIFF", async () => {
  for (const [format, file] of [["JXL", "gradient.jxl"], ["TIFF", "gradient-lzw.tif"]] as const) {
    const { response } = await handleRequest({ op: "decode", format, data: fixture(file) });
    assert.ok(response.ok && "image" in response.result, format);
    // Only the pixels are handed over, not the memory they came from.
    const { data } = response.result.image;
    assert.equal(data.buffer.byteLength, data.length, format);
  }
});

void test("replies with an error when the result can't be posted", async () => {
  const posted: CodecResponse[] = [];
  const scope: WorkerScope = {
    onmessage: null,
    onmessageerror: null,
    postMessage: (message) => {
      if (posted.length === 0 && message.ok) throw new Error("out of memory");
      posted.push(message);
    },
  };
  serve(scope);
  const request: CodecRequest = { op: "decode", format: "TIFF", data: fixture("gradient-lzw.tif") };
  scope.onmessage?.({ data: request });
  while (posted.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posted, [{ ok: false, error: "out of memory" }]);
});

void test("a request that arrives unreadable stops the worker with an error", () => {
  const scope: WorkerScope = { onmessage: null, onmessageerror: null, postMessage: () => undefined };
  serve(scope);
  // Thrown out of the handler, so the page's onerror sees it.
  assert.throws(() => scope.onmessageerror?.(), /could not be read/);
});
