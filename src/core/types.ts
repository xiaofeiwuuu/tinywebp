/** Image formats this library can read and write. */
export type ImageFormat = 'png' | 'jpeg' | 'webp';

/** Decoded 8-bit RGBA pixels (structurally compatible with DOM `ImageData`). */
export interface RawImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type CompressInput = Uint8Array | ArrayBuffer | Blob;

export interface CompressOptions {
  /** Output format. `'auto'` (default) keeps the source format. */
  format?: 'auto' | ImageFormat;
  /**
   * JPEG / WebP quality.
   * - `'auto'` (default): search for the smallest file whose SSIM against the
   *   source stays above {@link CompressOptions.targetSsim}.
   * - `1`–`100`: encode once at exactly this quality.
   *
   * Ignored for PNG output, which is controlled by `colors`.
   */
  quality?: 'auto' | number;
  /**
   * SSIM the `'auto'` quality search must reach (0–1). Default `0.97`.
   *
   * Images whose long side exceeds ~4500 px are scored after downscaling
   * towards 3000 px, i.e. as they look when viewed whole rather than at 100%.
   */
  targetSsim?: number;
  /**
   * Pixel-exact output, including the RGB of fully transparent pixels.
   * Only valid for PNG and WebP. Default `false`.
   */
  lossless?: boolean;
  /**
   * Palette size for lossy PNG output (2–256).
   *
   * When omitted, 256 colours are used and the result is checked: if a
   * palette visibly degrades the image, PNG output falls back to lossless.
   * An explicit value is always honoured.
   */
  colors?: number;
  /**
   * Apply error-diffusion dithering to lossy PNG output. Default `false`.
   *
   * At 256 colours dithering makes files larger and measurably less faithful;
   * turn it on for small palettes or large smooth gradients that show banding.
   */
  dither?: boolean;
  /** Downscale (never upscale) to fit within this width, keeping aspect ratio. */
  maxWidth?: number;
  /** Downscale (never upscale) to fit within this height, keeping aspect ratio. */
  maxHeight?: number;
  /** RGB colour placed behind transparent pixels for JPEG output. Default white. */
  background?: readonly [number, number, number];
  /**
   * Reject images with more pixels than this before decoding (decompression
   * bomb guard). Default 40 000 000.
   */
  maxPixels?: number;
  /**
   * Speed / size trade-off of the encoders. Default `'balanced'`.
   * - `'fast'`: JPEG ~25% faster and ~4% larger (baseline instead of
   *   progressive); WebP about twice as fast at similar size; PNG ~20% faster
   *   and ~2% larger.
   * - `'best'`: 2–4% smaller for 20–40% more time (PNG about 2.5× the time).
   *
   * Visual quality is governed by `quality` / `targetSsim`, not by this.
   */
  effort?: 'fast' | 'balanced' | 'best';
  /** Aborts between pipeline stages. Use the worker pool to interrupt a stage. */
  signal?: AbortSignal;
}

export interface CompressResult {
  /** Encoded bytes. Equal to the input bytes when `optimized` is `false`. */
  data: Uint8Array;
  format: ImageFormat;
  mimeType: string;
  /** File extension without the dot. */
  extension: string;
  width: number;
  height: number;
  originalFormat: ImageFormat;
  originalSize: number;
  size: number;
  /** `size / originalSize`. */
  ratio: number;
  /**
   * `false` when re-encoding did not shrink the file and the original bytes
   * are returned unchanged.
   */
  optimized: boolean;
  /** JPEG / WebP quality that was used, when lossy. */
  quality?: number;
  /** Whether the output is pixel-exact relative to the (resized) source. */
  lossless: boolean;
}

export interface ImageInfo {
  format: ImageFormat;
  width: number;
  height: number;
  animated: boolean;
}

/** WASM binaries the pipeline may need. */
export type WasmAsset =
  'png' | 'oxipng' | 'jpeg-dec' | 'jpeg-enc' | 'webp-dec' | 'webp-enc' | 'webp-enc-simd' | 'resize';

/** Environment-specific hooks injected into the shared pipeline. */
export interface Platform {
  /**
   * Returns a compiled module for `asset`, or `undefined` to let the codec
   * locate its own binary (bundler-managed URLs in the browser).
   */
  loadWasm(asset: WasmAsset): Promise<WebAssembly.Module | undefined>;
}

export interface Compressor {
  compress: (input: CompressInput, options?: CompressOptions) => Promise<CompressResult>;
  /** Reads format and dimensions from the header without decoding pixels. */
  probe: (input: CompressInput) => Promise<ImageInfo>;
}
