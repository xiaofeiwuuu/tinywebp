import { parentPort } from 'node:worker_threads';

import { createCompressor } from '../core/pipeline.js';
import { handleRequest, type WorkerRequest } from '../core/protocol.js';
import { nodePlatform } from './platform.js';

if (!parentPort) throw new Error('tinywebp: this module must run in a worker thread');

const port = parentPort;
const compressor = createCompressor(nodePlatform);

port.on('message', (request: WorkerRequest) => {
  const { id } = request;
  void handleRequest(compressor, request)
    .then(({ response, transfer }) => port.postMessage(response, transfer))
    .catch((error: unknown) => {
      // The result could not be posted; report that instead of going silent.
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({ id, ok: false, error: { code: 'WORKER_ERROR', message } }, []);
    });
});
