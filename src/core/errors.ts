export type TinyWebpErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'UNSUPPORTED_ANIMATION'
  | 'INVALID_IMAGE'
  | 'INVALID_OPTIONS'
  | 'IMAGE_TOO_LARGE'
  | 'CODEC_LOAD_FAILED'
  | 'ENCODE_FAILED'
  | 'TIMEOUT'
  | 'QUEUE_FULL'
  | 'ABORTED'
  | 'WORKER_ERROR';

/** Every error thrown on purpose by this library. Branch on `code`. */
export class TinyWebpError extends Error {
  readonly code: TinyWebpErrorCode;

  constructor(code: TinyWebpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TinyWebpError';
    this.code = code;
  }
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new TinyWebpError('ABORTED', 'Compression was aborted', { cause: signal.reason });
  }
}
