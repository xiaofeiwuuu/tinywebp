import { createCompressor } from '../core/pipeline.js';
import { browserPlatform } from './platform.js';

export * from '../core/public.js';

const compressor = createCompressor(browserPlatform);

/**
 * Compresses one image on the calling thread. On the main thread this blocks
 * rendering while it runs; prefer `createWorkerPool` from `tinywebp/worker`.
 */
export const compress = compressor.compress;
/** Reads format and dimensions from the header without decoding pixels. */
export const probe = compressor.probe;
