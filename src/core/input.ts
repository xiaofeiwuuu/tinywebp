import { TinyWebpError } from './errors.js';
import type { CompressInput } from './types.js';

/*
 * Inputs are recognised by shape, not with `instanceof`: a Uint8Array or Blob
 * created in another realm (an iframe, a Node `vm` context) has a different
 * constructor and would otherwise be rejected.
 */

const tagOf = (value: unknown): string => Object.prototype.toString.call(value);

const isBlob = (input: unknown): input is Blob => {
  const tag = tagOf(input);
  return tag === '[object Blob]' || tag === '[object File]';
};

/**
 * The bytes of an in-memory input, without copying; `undefined` for anything
 * else. Synchronous, so a caller can snapshot the bytes before yielding.
 */
export function viewBytes(input: unknown): Uint8Array | undefined {
  // Hand a Uint8Array back as it is, so "returned unchanged" stays the same object.
  if (tagOf(input) === '[object Uint8Array]') return input as Uint8Array;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (tagOf(input) === '[object ArrayBuffer]') return new Uint8Array(input as ArrayBuffer);
  return undefined;
}

const unsupported = (): TinyWebpError =>
  new TinyWebpError('INVALID_OPTIONS', 'Input must be a Uint8Array, ArrayBuffer or Blob');

/** All the bytes of `input`. In-memory inputs are returned as views, not copies. */
export async function toBytes(input: CompressInput): Promise<Uint8Array> {
  const bytes = viewBytes(input);
  if (bytes) return bytes;
  if (isBlob(input)) return new Uint8Array(await input.arrayBuffer());
  throw unsupported();
}

/** Up to `limit` leading bytes of `input`, reading no more of a Blob than that. */
export async function headBytes(input: CompressInput, limit: number): Promise<Uint8Array> {
  const bytes = viewBytes(input);
  if (bytes) return bytes;
  if (isBlob(input)) return new Uint8Array(await input.slice(0, limit).arrayBuffer());
  throw unsupported();
}
