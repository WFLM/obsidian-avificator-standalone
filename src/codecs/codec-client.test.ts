import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { CodecClient } from "./codec-client";
import type { CodecRequest, CodecResponse, WorkerLike } from "./codec-protocol";
import type { RgbaImage } from "./codec-types";

class FakeWorker implements WorkerLike {
  transferred: Transferable[] = [];
  terminated = false;
  onmessage: ((event: { data: CodecResponse }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;

  postMessage(_message: CodecRequest, transfer: Transferable[]): void {
    this.transferred = transfer;
  }

  terminate(): void {
    this.terminated = true;
  }
}

const IMAGE: RgbaImage = { data: new Uint8ClampedArray(4), width: 1, height: 1, colourSpace: "srgb" };
const OPTIONS = { quality: 80, speed: 8 };

Object.assign(globalThis, { window: globalThis });

function setUp(context: TestContext) {
  // A real timeout would keep a failed test running.
  context.mock.timers.enable({ apis: ["setInterval"] });
  const workers: FakeWorker[] = [];
  const client = new CodecClient(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  });
  return { client, workers };
}

// WebAssembly memory is freed only with its worker.
void test("runs each request in a worker of its own", async (context) => {
  const { client, workers } = setUp(context);
  assert.equal(workers.length, 0);
  for (const index of [0, 1]) {
    const done = client.encode(IMAGE, OPTIONS);
    assert.equal(workers.length, index + 1);
    assert.equal(workers[index]?.terminated, false);
    workers[index]?.onmessage?.({ data: { ok: true, result: { avif: new Uint8Array([1]) } } });
    assert.deepEqual(await done, new Uint8Array([1]));
    assert.equal(workers[index]?.terminated, true);
  }
});

void test("hands the pixels and the file over rather than copying them", async (context) => {
  const { client, workers } = setUp(context);
  const file = new Uint8Array(1);
  const requests = [client.encode(IMAGE, OPTIONS), client.decode("HEIC", file)];
  assert.deepEqual(
    workers.map(({ transferred }) => transferred),
    [[IMAGE.data.buffer], [file.buffer]]
  );
  client.dispose();
  await Promise.allSettled(requests);
});

const FAILURES: [string, RegExp, (worker: FakeWorker) => void][] = [
  // Out of WebAssembly memory comes back this way.
  ["an error reply", /^Error: Aborted\(\)$/, (worker) =>
    worker.onmessage?.({ data: { ok: false, error: "Aborted()" } })],
  ["a crash", /out of memory/, (worker) => worker.onerror?.({ message: "out of memory" })],
  ["a reply that can't be read", /could not be read/, (worker) => worker.onmessageerror?.()],
];
for (const [name, message, fail] of FAILURES) {
  void test(`rejects and stops the worker after ${name}`, async (context) => {
    const { client, workers } = setUp(context);
    const done = client.decode("HEIC", new Uint8Array(1));
    assert.ok(workers[0]);
    fail(workers[0]);
    await assert.rejects(done, message);
    assert.equal(workers[0].terminated, true);
  });
}

void test("rejects and stops the worker when a request can't be sent", async () => {
  const worker = new FakeWorker();
  worker.postMessage = () => {
    throw new Error("could not be cloned");
  };
  await assert.rejects(new CodecClient(() => worker).encode(IMAGE, OPTIONS), /could not be cloned/);
  assert.equal(worker.terminated, true);
});

for (const [name, minutes, start] of [
  ["ten minutes", 10, (client) => client.decode("HEIC", new Uint8Array(1))],
  // At the slowest speed, on a slow phone, it may need this long.
  ["more for a large photo", 34, (client) =>
    client.encode({ ...IMAGE, width: 6000, height: 4000 }, OPTIONS)],
] as [string, number, (client: CodecClient) => Promise<unknown>][]) {
  void test(`stops a hung worker after ${name}`, async (context) => {
    const { client, workers } = setUp(context);
    const done = start(client);
    let isSettled = false;
    done.catch(() => undefined).finally(() => (isSettled = true));
    context.mock.timers.tick(minutes * 60_000 - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(isSettled, false);
    context.mock.timers.tick(1);
    await assert.rejects(done, /timed out/);
    assert.equal(workers[0]?.terminated, true);
  });
}

// iOS stops an app in the background. When the user returns, the time that has
// passed is over, but the worker hasn't had it.
void test("doesn't count the time when the app was stopped", async (context) => {
  let beat = (): void => undefined;
  context.mock.method(globalThis, "setInterval", (callback: () => void) => {
    beat = callback;
    return 1;
  });
  context.mock.method(globalThis, "setTimeout", () => assert.fail("One timer would count it"));
  const worker = new FakeWorker();
  const done = new CodecClient(() => worker).encode(IMAGE, OPTIONS);
  for (let count = 0; count < 5; count++) beat();
  worker.onmessage?.({ data: { ok: true, result: { avif: new Uint8Array([1]) } } });
  assert.deepEqual(await done, new Uint8Array([1]));
});

void test("dispose rejects running and later requests", async (context) => {
  const { client, workers } = setUp(context);
  const running = [client.encode(IMAGE, OPTIONS), client.decode("HEIC", new Uint8Array(1))];
  client.dispose();
  for (const request of running) await assert.rejects(request, /turned off/);
  assert.deepEqual(workers.map(({ terminated }) => terminated), [true, true]);
  await assert.rejects(client.encode(IMAGE, OPTIONS), /turned off/);
  assert.equal(workers.length, 2);
});
