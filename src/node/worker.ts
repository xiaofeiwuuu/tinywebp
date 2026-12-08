import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';

import {
  createWorkerPool as createPool,
  type WorkerHandle,
  type WorkerPool,
  type WorkerPoolOptions,
} from '../core/pool.js';
import type { WorkerResponse } from '../core/protocol.js';

export * from '../core/public.js';
export type { WorkerPool, WorkerPoolOptions };

const MAX_DEFAULT_WORKERS = 4;

function spawn(): WorkerHandle {
  const worker = new Worker(new URL('./worker-script.node.js', import.meta.url));
  // Idle workers must not keep the process alive; `setActive` re-refs them.
  worker.unref();
  return {
    post: (request, transfer) => worker.postMessage(request, transfer),
    onMessage: (listener) => worker.on('message', (response: WorkerResponse) => listener(response)),
    onError: (listener) => {
      worker.on('error', listener);
      worker.on('messageerror', listener);
      // A thread can die without an `error` event (e.g. `process.exit()` inside
      // it). The pool ignores this for workers it terminated itself.
      worker.on('exit', (code) => listener(new Error(`Worker exited with code ${code}`)));
    },
    terminate: () => void worker.terminate(),
    setActive: (active) => (active ? worker.ref() : worker.unref()),
  };
}

/**
 * Creates a pool of worker threads so compression never blocks the event
 * loop. Defaults to one worker per spare core, capped at 4.
 */
export function createWorkerPool(options?: WorkerPoolOptions): WorkerPool {
  const defaultSize = Math.min(MAX_DEFAULT_WORKERS, Math.max(1, availableParallelism() - 1));
  return createPool(spawn, defaultSize, options);
}
