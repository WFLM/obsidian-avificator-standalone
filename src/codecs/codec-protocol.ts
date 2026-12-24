import type { AvifOptions, BuiltinFormat, RgbaImage } from "./codec-types";

export type CodecRequest =
  | { op: "encode"; image: RgbaImage; options: AvifOptions }
  | { op: "decode"; format: BuiltinFormat; data: Uint8Array };

export type CodecResult = { avif: Uint8Array } | { image: RgbaImage };

export type CodecResponse =
  | { ok: true; result: CodecResult }
  | { ok: false; error: string };

// The parts of a Worker the client uses, so tests can stand in for one.
export interface WorkerLike {
  postMessage(message: CodecRequest, transfer: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: CodecResponse }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  onmessageerror: (() => void) | null;
}
