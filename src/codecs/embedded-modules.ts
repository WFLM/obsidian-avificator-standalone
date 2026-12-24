import { inflateSync, strToU8 } from "fflate";
import { PACKED_MODULES } from "../generated/modules";

export type ModuleName = keyof typeof PACKED_MODULES;

const PAGE_BYTES = 65_536;
// The bundled modules can't use more.
const MAX_MEMORY_BYTES = 2 ** 31;

export function unpackModule(packed: string): Uint8Array<ArrayBuffer> {
  // One byte per character, which fflate calls Latin-1.
  const bytes = strToU8(atob(packed), true);
  // fflate allocates a plain ArrayBuffer for the output.
  return inflateSync(bytes) as Uint8Array<ArrayBuffer>;
}

// Growing in steps, as the modules do themselves, makes WebKit copy all of the
// memory each time. Memory that is reserved but not used costs nothing.
function reserveMemory(instance: WebAssembly.Instance, bytes: number): void {
  const memory = Object.values(instance.exports).find((item) => item instanceof WebAssembly.Memory);
  if (!memory) return;
  const missing = Math.min(bytes, MAX_MEMORY_BYTES) - memory.buffer.byteLength;
  if (missing <= 0) return;
  try {
    memory.grow(Math.ceil(missing / PAGE_BYTES));
  } catch {
    // Too much for this device at once; the module will grow it as needed.
  }
}

// Gives Emscripten's instantiateWasm option for a bundled module.
export async function moduleLoader(name: ModuleName, memoryBytes = 0) {
  const module = await WebAssembly.compile(unpackModule(PACKED_MODULES[name]));
  return (
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance) => void
  ): WebAssembly.Exports => {
    const instance = new WebAssembly.Instance(module, imports);
    reserveMemory(instance, memoryBytes);
    done(instance);
    return instance.exports;
  };
}
