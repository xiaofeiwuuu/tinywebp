import type { Platform } from '../core/types.js';

/**
 * In the browser each codec fetches its own `.wasm` through the
 * `new URL(..., import.meta.url)` references that bundlers rewrite.
 */
export const browserPlatform: Platform = {
  loadWasm: () => Promise.resolve(undefined),
};
