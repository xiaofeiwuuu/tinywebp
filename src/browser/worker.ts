import {
  createWorkerPool as createPool,
  type WorkerHandle,
  type WorkerPool,
  type WorkerPoolOptions,
} from '../core/pool.js';
import type { WorkerResponse } from '../core/protocol.js';

export * from '../core/public.js';
export type { WorkerPool, WorkerPoolOptions };

/** Each worker holds decoded pixels, so stay conservative for mobile devices. */
const MAX_DEFAULT_WORKERS = 2;

function spawn(): WorkerHandle {
  const worker = new Worker(new URL('./worker-script.browser.js', import.meta.url), {
    type: 'module',
  });
  return {
    post: (request, transfer) => worker.postMessage(request, transfer),
    onMessage: (listener) => {
      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) =>
        listener(event.data),
      );
    },
    onError: (listener) => {
      worker.addEventListener('error', (event) => listener(event.error ?? event.message));
      worker.addEventListener('messageerror', () => listener(new Error('Undeliverable message')));
    },
    terminate: () => worker.terminate(),
  };
}

/**
 * Creates a pool of Web Workers so compression never blocks the page.
 * Defaults to 2 workers (1 on single-core devices).
 */
export function createWorkerPool(options?: WorkerPoolOptions): WorkerPool {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 2;
  const defaultSize = Math.min(MAX_DEFAULT_WORKERS, Math.max(1, cores - 1));
  return createPool(spawn, defaultSize, options);
}
