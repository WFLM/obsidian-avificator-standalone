import { serve, type WorkerScope } from "./codec-worker";

serve(self as unknown as WorkerScope);
