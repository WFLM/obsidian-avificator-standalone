// Parts of brotli.js that it gives no types for.
declare module "*/brotli/dec/streams.js" {
  export class BrotliInput {
    constructor(buffer: Uint8Array);
  }
  export class BrotliOutput {
    constructor(buffer: Uint8Array);
    readonly buffer: Uint8Array;
    readonly pos: number;
  }
}

declare module "*/brotli/dec/decode.js" {
  import type { BrotliInput, BrotliOutput } from "*/brotli/dec/streams.js";
  export function BrotliDecompress(input: BrotliInput, output: BrotliOutput): void;
}
