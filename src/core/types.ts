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
   * The search stays within 60–95. If nothing in that range reaches the
   * target, the quality that came closest is used and the result carries a
   * `TARGET_NOT_REACHED` warning.
   *
   * Not growing the file comes first: when the source already has the output
   * format, is not resized, and the encode is no smaller, the original is
   * returned unchanged (so a fixed quality was not applied) and flagged
   * `ORIGINAL_RETURNED`.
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
   * An explicit value always quantizes, without that check.
   *
   * Not growing the file still comes first: when the source is already a PNG,
   * is not resized, and the quantized file is no smaller, the original is
   * returned unchanged (with more colours than asked for) and flagged
   * `ORIGINAL_RETURNED`.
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

/**
 * Ways in which a result falls short of what was asked for.
 * - `TARGET_NOT_REACHED`: no quality the search tried reached `targetSsim`.
 *   The closest one is used (see `searchScore`): normally the highest, 95,
 *   but a lower one when it scored at least as well.
 * - `BIT_DEPTH_REDUCED`: a 16-bit PNG was reduced to 8 bits per sample.
 * - `ORIGINAL_RETURNED`: the input bytes are returned unchanged because
 *   re-encoding did not make them smaller. Explicit `quality` / `colors` were
 *   therefore not applied and the file keeps its metadata.
 */
export type CompressWarning = 'TARGET_NOT_REACHED' | 'BIT_DEPTH_REDUCED' | 'ORIGINAL_RETURNED';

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
  /**
   * Whether the output is pixel-exact relative to the (resized) source.
   * `false` for a 16-bit PNG that was reduced to 8 bits.
   */
  lossless: boolean;
  /**
   * Fidelity (0–1) the automatic quality search measured for `quality`.
   *
   * This is the search's own trial figure, not a measurement of the returned
   * file: it is taken on a sample of large images, with the trial encoder
   * settings, and combines luma SSIM with a colour term, so it is not a plain
   * SSIM. Present only when the returned bytes are a JPEG or WebP encoded at
   * an automatically chosen quality; absent for a fixed `quality`, lossless
   * output, PNG output, and when the original is returned.
   */
  searchScore?: number;
  /**
   * What fell short of the request, for the bytes actually returned. Empty
   * when nothing did. When the original is returned this is exactly
   * `['ORIGINAL_RETURNED']`, whatever the discarded candidate was like.
   */
  warnings: readonly CompressWarning[];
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
