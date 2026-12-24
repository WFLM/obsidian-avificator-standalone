/// <reference path="../../node_modules/@jsquash/avif/emscripten-types.d.ts" />
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import avifEncoderFactory from "@jsquash/avif/codec/enc/avif_enc.js";
import { moduleLoader, unpackModule, type ModuleName } from "./embedded-modules";
import { PACKED_MODULES } from "../generated/modules";

const MODULE_FILES: [ModuleName, string][] = [
  ["avif", "node_modules/@jsquash/avif/codec/enc/avif_enc.wasm"],
  ["heic", "node_modules/libheif-js/libheif-wasm/libheif.wasm"],
  ["jxl", "node_modules/@jsquash/jxl/codec/dec/jxl_dec.wasm"],
];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

for (const [name, path] of MODULE_FILES) {
  void test(`unpacks the ${name} module to the npm bytes`, () => {
    const original = readFileSync(path);
    assert.equal(sha256(unpackModule(PACKED_MODULES[name])), sha256(original));
  });
}

// Growing it later would copy it in WebKit.
void test("reserves the memory a module will need", async () => {
  const memoryOf = async (bytes?: number): Promise<number> => {
    const load = await moduleLoader("avif", bytes);
    let size = 0;
    await avifEncoderFactory({
      noInitialRun: true,
      instantiateWasm: (imports, done) =>
        load(imports, (instance) => {
          const memory = Object.values(instance.exports).find(
            (item) => item instanceof WebAssembly.Memory
          );
          size = memory?.buffer.byteLength ?? 0;
          done(instance);
        }),
    });
    return size;
  };
  const initial = await memoryOf();
  assert.ok(initial < 100_000_000);
  assert.equal(await memoryOf(100_000_000), Math.ceil(100_000_000 / 65_536) * 65_536);
  // More than the module may have.
  assert.equal(await memoryOf(5_000_000_000), 2 ** 31);
});
