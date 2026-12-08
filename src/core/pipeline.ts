import { createCodecs, type Codecs } from './codecs.js';
import { TinyWebpError, throwIfAborted } from './errors.js';
import { probeBytes } from './probe.js';
import { hasAtMostColors, quantize } from './quantize.js';
import { downscale, sampleForSearch } from './sample.js';
import { ssim } from './ssim.js';
import type {
  CompressInput,
  CompressOptions,
  CompressResult,
  Compressor,
  ImageFormat,
  Platform,
  RawImage,
} from './types.js';

const DEFAULT_MAX_PIXELS = 40_000_000;
const DEFAULT_TARGET_SSIM = 0.97;
/** Luma SSIM cannot see chroma damage, so the search never goes below this. */
const MIN_QUALITY = 60;
const MAX_QUALITY = 95;
const DEFAULT_COLORS = 256;
const DITHER_STRENGTH = 0.85;
/**
 * A palette cannot represent some images (noisy, photographic content).
 * Below this SSIM a default-settings quantized PNG is discarded in favour of
 * lossless output.
 */
const PNG_QUANTIZE_FLOOR = 0.85;

const MIME_TYPES: Record<ImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const EXTENSIONS: Record<ImageFormat, string> = { png: 'png', jpeg: 'jpg', webp: 'webp' };

interface ResolvedOptions {
  format: ImageFormat;
  quality: 'auto' | number;
  targetSsim: number;
  lossless: boolean;
  /** `undefined` means the default palette size with the lossless safety net. */
  colors: number | undefined;
  dither: boolean;
  maxWidth: number;
  maxHeight: number;
  background: readonly [number, number, number];
  maxPixels: number;
  signal: AbortSignal | undefined;
}

interface Encoded {
  data: Uint8Array;
  lossless: boolean;
  quality?: number;
}

const invalidOption = (message: string): TinyWebpError =>
  new TinyWebpError('INVALID_OPTIONS', message);

function requireRange(name: string, value: number, min: number, max: number): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < min || value > max) {
    throw invalidOption(`\`${name}\` must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function resolveBackground(
  background: CompressOptions['background'],
): ResolvedOptions['background'] {
  if (background === undefined) return [255, 255, 255];
  if (!Array.isArray(background) || background.length !== 3) {
    throw invalidOption('`background` must be an [r, g, b] array');
  }
  const [r, g, b] = background as readonly number[];
  return [
    requireRange('background[0]', r, 0, 255),
    requireRange('background[1]', g, 0, 255),
    requireRange('background[2]', b, 0, 255),
  ];
}

function resolveOptions(options: CompressOptions, sourceFormat: ImageFormat): ResolvedOptions {
  const format = !options.format || options.format === 'auto' ? sourceFormat : options.format;
  if (!Object.hasOwn(MIME_TYPES, format)) {
    throw invalidOption(`Unknown output format: ${String(options.format)}`);
  }
  const lossless = options.lossless ?? false;
  if (lossless && format === 'jpeg') {
    throw invalidOption('`lossless` is not available for JPEG output; use PNG or WebP');
  }
  const quality = options.quality ?? 'auto';
  return {
    format,
    quality: quality === 'auto' ? quality : Math.round(requireRange('quality', quality, 1, 100)),
    targetSsim: requireRange('targetSsim', options.targetSsim ?? DEFAULT_TARGET_SSIM, 0, 1),
    lossless,
    colors:
      options.colors === undefined
        ? undefined
        : Math.round(requireRange('colors', options.colors, 2, 256)),
    dither: options.dither ?? false,
    maxWidth: requireRange('maxWidth', options.maxWidth ?? Infinity, 1, Infinity),
    maxHeight: requireRange('maxHeight', options.maxHeight ?? Infinity, 1, Infinity),
    background: resolveBackground(options.background),
    maxPixels: requireRange('maxPixels', options.maxPixels ?? DEFAULT_MAX_PIXELS, 1, Infinity),
    signal: options.signal,
  };
}

export async function toBytes(input: CompressInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return new Uint8Array(await input.arrayBuffer());
  }
  throw invalidOption('Input must be a Uint8Array, ArrayBuffer or Blob');
}

function hasTransparency(image: RawImage): boolean {
  const { data } = image;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) return true;
  }
  return false;
}

/** Composites the image over an opaque background (JPEG has no alpha). */
function flatten(image: RawImage, background: readonly [number, number, number]): RawImage {
  const { data, width, height } = image;
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255;
    out[i] = data[i] * alpha + background[0] * (1 - alpha);
    out[i + 1] = data[i + 1] * alpha + background[1] * (1 - alpha);
    out[i + 2] = data[i + 2] * alpha + background[2] * (1 - alpha);
    out[i + 3] = 255;
  }
  return { data: out, width, height };
}

function fitWithin(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** SSIM of two same-sized images, measured the way the quality search does. */
function similarity(reference: RawImage, candidate: RawImage): number {
  const a = sampleForSearch(reference);
  const b = sampleForSearch(candidate);
  return ssim(downscale(a.image, a.scale), downscale(b.image, b.scale));
}

/**
 * Binary-searches the lowest quality whose round-tripped SSIM stays at or
 * above `targetSsim`, measured on a sample of the image.
 */
async function searchQuality(
  image: RawImage,
  targetSsim: number,
  signal: AbortSignal | undefined,
  roundTrip: (sample: RawImage, quality: number) => Promise<RawImage>,
): Promise<number> {
  const { image: sample, scale } = sampleForSearch(image);
  const reference = downscale(sample, scale);
  let low = MIN_QUALITY;
  let high = MAX_QUALITY;
  while (low < high) {
    throwIfAborted(signal);
    const quality = (low + high) >> 1;
    const score = ssim(reference, downscale(await roundTrip(sample, quality), scale));
    if (score >= targetSsim) high = quality;
    else low = quality + 1;
  }
  return low;
}

async function encodeJpeg(codecs: Codecs, image: RawImage, o: ResolvedOptions): Promise<Encoded> {
  const opaque = hasTransparency(image) ? flatten(image, o.background) : image;
  const quality =
    o.quality === 'auto'
      ? await searchQuality(opaque, o.targetSsim, o.signal, async (sample, q) =>
          codecs.decodeJpeg(await codecs.encodeJpeg(sample, { quality: q })),
        )
      : o.quality;
  return { data: await codecs.encodeJpeg(opaque, { quality }), lossless: false, quality };
}

async function encodeWebp(codecs: Codecs, image: RawImage, o: ResolvedOptions): Promise<Encoded> {
  if (o.lossless) {
    return {
      data: await codecs.encodeWebp(image, { quality: 100, lossless: true }),
      lossless: true,
    };
  }
  const quality =
    o.quality === 'auto'
      ? await searchQuality(image, o.targetSsim, o.signal, async (sample, q) =>
          codecs.decodeWebp(await codecs.encodeWebp(sample, { quality: q, lossless: false })),
        )
      : o.quality;
  const data = await codecs.encodeWebp(image, { quality, lossless: false });
  return { data, lossless: false, quality };
}

async function encodePng(codecs: Codecs, image: RawImage, o: ResolvedOptions): Promise<Encoded> {
  const colors = o.colors ?? DEFAULT_COLORS;
  if (o.lossless || hasAtMostColors(image, colors)) {
    return { data: await codecs.encodePng(image, { exact: true }), lossless: true };
  }
  const quantized = quantize(image, {
    maxColors: colors,
    dither: o.dither ? DITHER_STRENGTH : 0,
  }).image;
  throwIfAborted(o.signal);
  // An explicit `colors` is an instruction; only the default gets the safety net.
  const tooLossy = o.colors === undefined && similarity(image, quantized) < PNG_QUANTIZE_FLOOR;
  if (tooLossy) return { data: await codecs.encodePng(image, { exact: true }), lossless: true };
  return { data: await codecs.encodePng(quantized, { exact: false }), lossless: false };
}

export function createCompressor(platform: Platform): Compressor {
  const codecs = createCodecs(platform);

  const decode = (bytes: Uint8Array, format: ImageFormat): Promise<RawImage> => {
    if (format === 'png') return codecs.decodePng(bytes);
    if (format === 'jpeg') return codecs.decodeJpeg(bytes);
    return codecs.decodeWebp(bytes);
  };

  const encode = (image: RawImage, o: ResolvedOptions): Promise<Encoded> => {
    if (o.format === 'png') return encodePng(codecs, image, o);
    if (o.format === 'jpeg') return encodeJpeg(codecs, image, o);
    return encodeWebp(codecs, image, o);
  };

  return {
    async probe(input) {
      return probeBytes(await toBytes(input));
    },

    async compress(input, options = {}) {
      throwIfAborted(options.signal);
      const bytes = await toBytes(input);
      const info = probeBytes(bytes);
      const o = resolveOptions(options, info.format);

      if (info.animated) {
        throw new TinyWebpError(
          'UNSUPPORTED_ANIMATION',
          `Animated ${info.format.toUpperCase()} images are not supported`,
        );
      }
      if (info.width * info.height > o.maxPixels) {
        throw new TinyWebpError(
          'IMAGE_TOO_LARGE',
          `Image is ${info.width}×${info.height}, above the ${o.maxPixels}-pixel limit`,
        );
      }

      const sameFormat = o.format === info.format;
      const decodeFailed = (cause: unknown): TinyWebpError =>
        new TinyWebpError('INVALID_IMAGE', `Failed to decode ${info.format} image`, { cause });

      let encoded: Encoded;
      let width = info.width;
      let height = info.height;
      let resized = false;
      // PNG carries no orientation, so its header dimensions are final.
      const fitsAsIs =
        info.format === 'png' && info.width <= o.maxWidth && info.height <= o.maxHeight;
      if (o.lossless && sameFormat && fitsAsIs) {
        // Recompress the file itself so 16-bit PNGs stay 16-bit.
        try {
          encoded = { data: await codecs.optimisePng(bytes), lossless: true };
        } catch (cause) {
          throw decodeFailed(cause);
        }
      } else {
        let image: RawImage;
        try {
          image = await decode(bytes, info.format);
        } catch (cause) {
          throw decodeFailed(cause);
        }
        throwIfAborted(o.signal);
        // Decide on the decoded size: EXIF rotation may have swapped the axes
        // relative to the header.
        const fitted = fitWithin(image.width, image.height, o.maxWidth, o.maxHeight);
        resized = fitted.width !== image.width || fitted.height !== image.height;
        if (resized) {
          image = await codecs.resize(image, fitted.width, fitted.height);
          throwIfAborted(o.signal);
        }
        ({ width, height } = image);
        encoded = await encode(image, o);
      }
      throwIfAborted(o.signal);

      // Re-encoding an already well-compressed file can grow it; keep the original.
      const optimized = encoded.data.byteLength < bytes.byteLength || !sameFormat || resized;
      const data = optimized ? encoded.data : bytes;
      const result: CompressResult = {
        data,
        format: o.format,
        mimeType: MIME_TYPES[o.format],
        extension: EXTENSIONS[o.format],
        width,
        height,
        originalFormat: info.format,
        originalSize: bytes.byteLength,
        size: data.byteLength,
        ratio: data.byteLength / bytes.byteLength,
        optimized,
        lossless: optimized ? encoded.lossless : true,
      };
      if (optimized && encoded.quality !== undefined) result.quality = encoded.quality;
      return result;
    },
  };
}
