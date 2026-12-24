import type { CodecRequest, CodecResponse, CodecResult, WorkerLike } from "./codec-protocol";
import type { AvifOptions, BuiltinFormat, RgbaImage } from "./codec-types";

// Only for a hung worker. At the slowest speed a slow phone may need a minute
// for a megapixel.
const TIMEOUT_MS = 600_000;
const PIXEL_TIMEOUT_MS = 0.06;
// The time is counted in steps: phones stop an app in the background, and its
// workers too, and this time doesn't count.
const STEP_MS = 10_000;

const STOPPED = "The converter was turned off";

// Runs each request in a worker of its own. WebAssembly memory never shrinks,
// and a large photo takes over a gigabyte, so it has to go with the worker.
export class CodecClient {
  private isDisposed = false;
  // End the running requests with an error.
  private readonly aborts = new Set<(error: Error) => void>();

  constructor(private readonly createWorker: () => WorkerLike) {}

  // The image's pixel buffer is handed to the worker and can't be used after.
  async encode(image: RgbaImage, options: AvifOptions): Promise<Uint8Array> {
    const result = await this.run(
      { op: "encode", image, options },
      [image.data.buffer],
      TIMEOUT_MS + image.width * image.height * PIXEL_TIMEOUT_MS
    );
    if (!("avif" in result)) throw new Error("Unexpected worker response");
    return result.avif;
  }

  // So is the file's.
  async decode(format: BuiltinFormat, data: Uint8Array<ArrayBuffer>): Promise<RgbaImage> {
    const result = await this.run({ op: "decode", format, data }, [data.buffer], TIMEOUT_MS);
    if (!("image" in result)) throw new Error("Unexpected worker response");
    return result.image;
  }

  // Rejects the running and later requests, so nothing goes on after the plugin
  // is turned off.
  dispose(): void {
    this.isDisposed = true;
    for (const abort of this.aborts) abort(new Error(STOPPED));
  }

  private async run(
    request: CodecRequest,
    transfer: Transferable[],
    timeoutMs: number
  ): Promise<CodecResult> {
    if (this.isDisposed) throw new Error(STOPPED);
    const worker = this.createWorker();
    let abort: ((error: Error) => void) | undefined;
    let timer: number | undefined;
    try {
      return await new Promise<CodecResult>((resolve, reject) => {
        abort = reject;
        this.aborts.add(abort);
        let stepsLeft = Math.ceil(timeoutMs / STEP_MS);
        timer = window.setInterval(() => {
          if (--stepsLeft <= 0) reject(new Error("The image conversion timed out"));
        }, STEP_MS);
        worker.onmessage = ({ data }: { data: CodecResponse }) => {
          if (data.ok) resolve(data.result);
          else reject(new Error(data.error));
        };
        worker.onerror = (event) => reject(new Error(event.message || "The converter stopped"));
        worker.onmessageerror = () => reject(new Error("The converted image could not be read"));
        worker.postMessage(request, transfer);
      });
    } finally {
      if (abort) this.aborts.delete(abort);
      window.clearInterval(timer);
      worker.terminate();
    }
  }
}
