import { createCompressor } from '../core/pipeline.js';
import { handleRequest, type WorkerRequest, type WorkerResponse } from '../core/protocol.js';
import { browserPlatform } from './platform.js';

/** The part of `DedicatedWorkerGlobalScope` used here (the DOM lib types `self` as `Window`). */
interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
const compressor = createCompressor(browserPlatform);

scope.onmessage = (event) => {
  const { id } = event.data;
  void handleRequest(compressor, event.data)
    .then(({ response, transfer }) => scope.postMessage(response, transfer))
    .catch((error: unknown) => {
      // The result could not be posted; report that instead of going silent.
      const message = error instanceof Error ? error.message : String(error);
      scope.postMessage({ id, ok: false, error: { code: 'WORKER_ERROR', message } }, []);
    });
};
