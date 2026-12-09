/** Environment-independent exports shared by every entry point. */
import type { CompressResult } from './types.js';

export { TinyWebpError, type TinyWebpErrorCode } from './errors.js';
export type {
  CompressInput,
  CompressOptions,
  CompressResult,
  CompressWarning,
  ImageFormat,
  ImageInfo,
} from './types.js';

/**
 * Wraps a result's bytes in a `Blob` of the right MIME type, ready for
 * `URL.createObjectURL`, `FormData` or `fetch`.
 *
 * Writing `new Blob([result.data])` yourself works at run time but does not
 * type-check under recent TypeScript, which cannot tell that the bytes are
 * not backed by a `SharedArrayBuffer`. This helper settles that once.
 */
export function toBlob(result: Pick<CompressResult, 'data' | 'mimeType'>): Blob {
  const { data } = result;
  // A Blob cannot be built from shared memory; the encoders never return
  // any, but an input handed back unchanged could be backed by it.
  const bytes = data.buffer instanceof ArrayBuffer ? data : data.slice();
  return new Blob([bytes as BlobPart], { type: result.mimeType });
}
