import { createCompressor } from '../core/pipeline.js';
import { nodePlatform } from './platform.js';

export * from '../core/public.js';

const compressor = createCompressor(nodePlatform);

/** Compresses one image on the calling thread. */
export const compress = compressor.compress;
/** Reads format and dimensions from the header without decoding pixels. */
export const probe = compressor.probe;
