import type { Platform, RawImage, WasmAsset } from './types.js';

/**
 * Lazy wrappers around the jSquash WASM codecs.
 *
 * Each codec module is imported and instantiated on first use, so a caller
 * that only ever writes WebP never loads the PNG or JPEG encoders.
 */

export interface JpegEncodeOptions {
  quality: number;
  /**
   * - `'progressive'`: smallest, about twice the encode time of the others.
   * - `'baseline'`: single scan, readable by every decoder, ~2% larger.
   * - `'sequential'`: single scan with the same quantization tables as
   *   `'progressive'`, so it decodes to the same pixels. Its tables can
   *   exceed what baseline decoders accept: for trial encodes only.
   */
  mode: 'progressive' | 'baseline' | 'sequential';
  /** Extra trellis passes: a few percent smaller, ~20% slower. */
  thorough: boolean;
}

export interface WebpEncodeOptions {
  quality: number;
  lossless: boolean;
  /** libwebp speed/size trade-off, 0 (fastest) – 6 (smallest). */
  method: number;
}

export interface PngEncodeOptions {
  /**
   * `false` lets the RGB of fully transparent pixels be rewritten (invisible,
   * and smaller); `true` preserves every byte.
   */
  exact: boolean;
  /** oxipng optimisation level, 1 (fastest) – 4 (smallest). */
  level: number;
}

export interface Codecs {
  decodePng(bytes: Uint8Array): Promise<RawImage>;
  decodeJpeg(bytes: Uint8Array): Promise<RawImage>;
  decodeWebp(bytes: Uint8Array): Promise<RawImage>;
  encodeJpeg(image: RawImage, options: JpegEncodeOptions): Promise<Uint8Array>;
  encodeWebp(image: RawImage, options: WebpEncodeOptions): Promise<Uint8Array>;
  /** Losslessly encodes raw pixels as PNG. */
  encodePng(image: RawImage, options: PngEncodeOptions): Promise<Uint8Array>;
  /** Losslessly recompresses an existing PNG file, keeping its bit depth. */
  optimisePng(bytes: Uint8Array, level: number): Promise<Uint8Array>;
  resize(image: RawImage, width: number, height: number): Promise<RawImage>;
}

/** jSquash `init` functions accept a precompiled module; their typings vary. */
type Init = (module?: WebAssembly.Module, emscriptenOptions?: object) => unknown;

/**
 * libjpeg prints a caution for every `'sequential'` encode with coarse tables.
 * That is expected for trial encodes and must not reach the host's stderr.
 */
const QUIET = { printErr: () => undefined };

/** Copies into a standalone ArrayBuffer, as the Emscripten bindings require. */
const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

/** Index of the Lanczos3 filter in the resize bindings. */
const LANCZOS3 = 3;

const asImageData = (image: RawImage): ImageData => image as unknown as ImageData;

function once<T>(factory: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= factory().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
    return cached;
  };
}

export function createCodecs(platform: Platform): Codecs {
  const start = async (init: Init, asset: WasmAsset, options?: object): Promise<void> => {
    const module = await platform.loadWasm(asset);
    await (options ? init(module, options) : init(module));
  };

  const png = once(async () => {
    const module = await import('@jsquash/png/decode.js');
    await start(module.init, 'png');
    return module;
  });

  const oxipng = once(async () => {
    // The single-threaded bindings, imported directly rather than through the
    // package's `optimise.js`: that wrapper tells raw pixels from file bytes
    // with `instanceof ImageData` (which Node lacks), and it also references a
    // multi-threaded build that bundlers would ship although it only ever
    // loads on cross-origin-isolated pages.
    const module = await import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js');
    await start(module.default, 'oxipng');
    return module;
  });

  const jpegDecoder = once(async () => {
    const module = await import('@jsquash/jpeg/decode.js');
    await start(module.init as Init, 'jpeg-dec');
    return module.default;
  });

  const jpegEncoder = once(async () => {
    const module = await import('@jsquash/jpeg/encode.js');
    await start(module.init as Init, 'jpeg-enc', QUIET);
    return module.default;
  });

  const webpDecoder = once(async () => {
    const module = await import('@jsquash/webp/decode.js');
    await start(module.init as Init, 'webp-dec');
    return module.default;
  });

  const webpEncoder = once(async () => {
    const [module, { simd }] = await Promise.all([
      import('@jsquash/webp/encode.js'),
      import('wasm-feature-detect'),
    ]);
    // The encoder picks its SIMD build by the same check, so the binary matches.
    await start(module.init as Init, (await simd()) ? 'webp-enc-simd' : 'webp-enc');
    return module.default;
  });

  const resizer = once(async () => {
    // The Lanczos bindings only: the package entry point also pulls in the
    // hqx and magic-kernel resamplers, which are never used here.
    const module = await import('@jsquash/resize/lib/resize/pkg/squoosh_resize.js');
    await start(module.default, 'resize');
    return module.resize;
  });

  return {
    async decodePng(bytes) {
      return (await png()).decode(toArrayBuffer(bytes));
    },
    async decodeJpeg(bytes) {
      // `preserveOrientation` bakes the EXIF rotation into the pixels, which
      // keeps the image upright once metadata is stripped.
      return (await jpegDecoder())(toArrayBuffer(bytes), { preserveOrientation: true });
    },
    async decodeWebp(bytes) {
      return (await webpDecoder())(toArrayBuffer(bytes));
    },
    async encodeJpeg(image, { quality, mode, thorough }) {
      const encode = await jpegEncoder();
      const options = {
        quality,
        baseline: mode === 'baseline',
        progressive: mode === 'progressive',
        trellis_multipass: thorough,
        trellis_opt_zero: thorough,
        trellis_opt_table: thorough,
      };
      return new Uint8Array(await encode(asImageData(image), options));
    },
    async encodeWebp(image, { quality, lossless, method }) {
      const encode = await webpEncoder();
      const options = lossless
        ? { lossless: 1, quality: 75, method, exact: 1 }
        : { quality, method };
      return new Uint8Array(await encode(asImageData(image), options));
    },
    async encodePng(image, { exact, level }) {
      const { optimise_raw } = await oxipng();
      return optimise_raw(image.data, image.width, image.height, level, false, !exact);
    },
    async optimisePng(bytes, level) {
      const { optimise } = await oxipng();
      return optimise(bytes, level, false, false);
    },
    async resize(image, width, height) {
      const resize = await resizer();
      const { data } = image;
      const input = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      // Premultiplied alpha and linear light, so edges neither fringe nor darken.
      const output = resize(input, image.width, image.height, width, height, LANCZOS3, true, true);
      return { data: output, width, height };
    },
  };
}
