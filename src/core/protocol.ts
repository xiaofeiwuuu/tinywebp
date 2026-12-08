import { TinyWebpError, type TinyWebpErrorCode } from './errors.js';
import type { CompressOptions, CompressResult, Compressor } from './types.js';

/** Options that survive structured cloning (an `AbortSignal` does not). */
export type TransferableOptions = Omit<CompressOptions, 'signal'>;

export interface WorkerRequest {
  id: number;
  bytes: Uint8Array;
  options: TransferableOptions;
}

export type WorkerResponse =
  | { id: number; ok: true; result: CompressResult }
  | { id: number; ok: false; error: { code: TinyWebpErrorCode; message: string } };

/** Runs one request inside a worker and lists the buffers to transfer back. */
export async function handleRequest(
  compressor: Compressor,
  request: WorkerRequest,
): Promise<{ response: WorkerResponse; transfer: ArrayBuffer[] }> {
  try {
    const result = await compressor.compress(request.bytes, request.options);
    // Hand the output over without copying, unless it is a view into a larger
    // buffer, in which case transferring would ship (and detach) all of it.
    const { data } = result;
    const ownsBuffer =
      data.buffer instanceof ArrayBuffer && data.byteLength === data.buffer.byteLength;
    if (!ownsBuffer) result.data = data.slice();
    const transfer = [result.data.buffer as ArrayBuffer];
    return { response: { id: request.id, ok: true, result }, transfer };
  } catch (error) {
    const code = error instanceof TinyWebpError ? error.code : 'WORKER_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    return { response: { id: request.id, ok: false, error: { code, message } }, transfer: [] };
  }
}
