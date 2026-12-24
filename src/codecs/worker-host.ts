import type { WorkerLike } from "./codec-protocol";
import { workerSource } from "../generated/worker-source";

let workerUrl: string | null = null;

// Plugins ship as one file, so the worker runs from a Blob URL.
export function createCodecWorker(): WorkerLike {
  workerUrl ??= URL.createObjectURL(new Blob([workerSource()], { type: "text/javascript" }));
  return new Worker(workerUrl) as unknown as WorkerLike;
}

export function revokeCodecWorkerUrl(): void {
  if (workerUrl) URL.revokeObjectURL(workerUrl);
  workerUrl = null;
}
