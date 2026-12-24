import { encodeAvif } from "./avif-encoder";
import type { CodecRequest, CodecResponse, CodecResult } from "./codec-protocol";
import type { BuiltinFormat, RgbaImage } from "./codec-types";
import { errorMessage } from "../error-message";
import { decodeHeic } from "./heic-decoder";
import { decodeJxl } from "./jxl-decoder";
import { decodeTiff } from "./tiff/tiff-decoder";

const DECODERS: Record<BuiltinFormat, (data: Uint8Array) => Promise<RgbaImage>> = {
  HEIC: decodeHeic,
  JXL: decodeJxl,
  TIFF: decodeTiff,
};

async function run(request: CodecRequest): Promise<CodecResult> {
  switch (request.op) {
    case "encode":
      return { avif: await encodeAvif(request.image, request.options) };
    case "decode":
      return { image: await DECODERS[request.format](request.data) };
  }
}

// Output buffers are handed over rather than copied.
function transferables(result: CodecResult): Transferable[] {
  return ["avif" in result ? result.avif.buffer : result.image.data.buffer];
}

function failure(error: unknown): CodecResponse {
  return { ok: false, error: errorMessage(error) };
}

// Never throws: a failure becomes an error response.
export async function handleRequest(
  request: CodecRequest
): Promise<{ response: CodecResponse; transfer: Transferable[] }> {
  try {
    const result = await run(request);
    return { response: { ok: true, result }, transfer: transferables(result) };
  } catch (error: unknown) {
    return { response: failure(error), transfer: [] };
  }
}

// The parts of the worker's global object used here.
export interface WorkerScope {
  onmessage: ((event: { data: CodecRequest }) => unknown) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: CodecResponse, transfer: Transferable[]): void;
}

// Every request gets a reply or stops the worker with an error, so the page
// never waits for its timeout.
export function serve(scope: WorkerScope): void {
  scope.onmessage = async ({ data: request }) => {
    const { response, transfer } = await handleRequest(request);
    try {
      scope.postMessage(response, transfer);
    } catch (error: unknown) {
      scope.postMessage(failure(error), []);
    }
  };
  scope.onmessageerror = () => {
    throw new Error("The image could not be read by the converter");
  };
}
