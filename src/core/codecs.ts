import { TinyWebpError } from './errors.js';
import type { Platform, RawImage, WasmAsset } from './types.js';

/**
 * Lazy wrappers around the jSquash WASM codecs.
 *
 * Each codec module is imported and instantiated on first use, so a caller
 * that only ever writes WebP never loads the PNG or JPEG encoders.
 *
 * The codecs' own low-level modules are used directly rather than the jSquash
 * wrapper functions. The wrappers remember a failed start forever, so one
 * dropped network request would break a codec until the page reloads; here a
 * failed load is forgotten and the next call tries again.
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

/** An Emscripten module factory, reduced to what is used here. */
type EmscriptenFactory<M> = (options: object) => Promise<M>;

interface JpegDecoderModule {
  decode(data: ArrayBuffer, preserveOrientation: boolean): RawImage | null;
}
interface JpegEncoderModule {
  encode(data: Uint8ClampedArray, width: number, height: number, options: object): Uint8Array;
}
interface WebpDecoderModule {
  decode(data: ArrayBuffer): RawImage | null;
}
interface WebpEncoderModule {
  encode(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    options: object,
  ): Uint8Array | null;
}

/**
 * libjpeg prints a caution for every `'sequential'` encode with coarse tables.
 * That is expected for trial encodes and must not reach the host's stderr.
 */
const QUIET = { printErr: () => undefined };

/** Index of the Lanczos3 filter in the resize bindings. */
const LANCZOS3 = 3;

/** Copies into a standalone ArrayBuffer, as the Emscripten bindings require. */
const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

/** A codec reported failure without saying why. */
const failed = (what: string): Error => new Error(`${what} failed`);

/**
 * Runs `factory` on first use and shares the result. A failure is reported as
 * `CODEC_LOAD_FAILED` and not remembered, so the next call starts over.
 */
function once<T>(name: string, factory: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= factory().catch((cause: unknown) => {
      cached = undefined;
      throw new TinyWebpError('CODEC_LOAD_FAILED', `Failed to load the ${name} codec`, { cause });
    });
    return cached;
  };
}

export function createCodecs(platform: Platform): Codecs {
  /** Starts a wasm-bindgen module, which fetches its own binary when given none. */
  const startBindgen = async (
    init: (module?: WebAssembly.Module) => Promise<unknown>,
    asset: WasmAsset,
  ): Promise<void> => {
    await init(await platform.loadWasm(asset));
  };

  /** Starts an Emscripten module, which fetches its own binary when given none. */
  const startEmscripten = async <M>(
    factory: unknown,
    asset: WasmAsset,
    options?: object,
  ): Promise<M> => {
    const binary = await platform.loadWasm(asset);
    const instantiateWasm = binary
      ? (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) => {
          const instance = new WebAssembly.Instance(binary, imports);
          done(instance);
          return instance.exports;
        }
      : undefined;
    // `noInitialRun`: never invoke anything in the module on our behalf.
    return (factory as EmscriptenFactory<M>)({ noInitialRun: true, instantiateWasm, ...options });
  };

  const png = once('PNG decoder', async () => {
    const module = await import('@jsquash/png/codec/pkg/squoosh_png.js');
    await startBindgen(module.default, 'png');
    return module;
  });

  const oxipng = once('PNG encoder', async () => {
    // The single-threaded build. The package also ships a multi-threaded one
    // that only ever loads on cross-origin-isolated pages; importing the
    // package entry point would make bundlers ship both.
    const module = await import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js');
    await startBindgen(module.default, 'oxipng');
    return module;
  });

  const jpegDecoder = once('JPEG decoder', async () => {
    const module = await import('@jsquash/jpeg/codec/dec/mozjpeg_dec.js');
    return startEmscripten<JpegDecoderModule>(module.default, 'jpeg-dec');
  });

  const jpegEncoder = once('JPEG encoder', async () => {
    const [module, { defaultOptions }] = await Promise.all([
      import('@jsquash/jpeg/codec/enc/mozjpeg_enc.js'),
      import('@jsquash/jpeg/meta.js'),
    ]);
    const encoder = await startEmscripten<JpegEncoderModule>(module.default, 'jpeg-enc', QUIET);
    return { encoder, defaultOptions };
  });

  const webpDecoder = once('WebP decoder', async () => {
    const module = await import('@jsquash/webp/codec/dec/webp_dec.js');
    return startEmscripten<WebpDecoderModule>(module.default, 'webp-dec');
  });

  const webpEncoder = once('WebP encoder', async () => {
    const [{ simd }, { defaultOptions }] = await Promise.all([
      import('wasm-feature-detect'),
      import('@jsquash/webp/meta.js'),
    ]);
    const useSimd = await simd();
    const module = useSimd
      ? await import('@jsquash/webp/codec/enc/webp_enc_simd.js')
      : await import('@jsquash/webp/codec/enc/webp_enc.js');
    const asset = useSimd ? 'webp-enc-simd' : 'webp-enc';
    const encoder = await startEmscripten<WebpEncoderModule>(module.default, asset);
    return { encoder, defaultOptions };
  });

  const resizer = once('resizer', async () => {
    // The Lanczos bindings only: the package entry point also pulls in the
    // hqx and magic-kernel resamplers, which are never used here.
    const module = await import('@jsquash/resize/lib/resize/pkg/squoosh_resize.js');
    await startBindgen(module.default, 'resize');
    return module.resize;
  });

  return {
    async decodePng(bytes) {
      const { decode } = await png();
      return decode(bytes);
    },
    async decodeJpeg(bytes) {
      const decoder = await jpegDecoder();
      // `preserveOrientation` bakes the EXIF rotation into the pixels, which
      // keeps the image upright once metadata is stripped.
      const image = decoder.decode(toArrayBuffer(bytes), true);
      if (!image) throw failed('JPEG decoding');
      return image;
    },
    async decodeWebp(bytes) {
      const decoder = await webpDecoder();
      const image = decoder.decode(toArrayBuffer(bytes));
      if (!image) throw failed('WebP decoding');
      return image;
    },
    async encodeJpeg(image, { quality, mode, thorough }) {
      const { encoder, defaultOptions } = await jpegEncoder();
      return encoder.encode(image.data, image.width, image.height, {
        ...defaultOptions,
        quality,
        baseline: mode === 'baseline',
        progressive: mode === 'progressive',
        trellis_multipass: thorough,
        trellis_opt_zero: thorough,
        trellis_opt_table: thorough,
      });
    },
    async encodeWebp(image, { quality, lossless, method }) {
      const { encoder, defaultOptions } = await webpEncoder();
      const options = lossless
        ? { lossless: 1, quality: 75, method, exact: 1 }
        : { quality, method };
      const result = encoder.encode(image.data, image.width, image.height, {
        ...defaultOptions,
        ...options,
      });
      if (!result) throw failed('WebP encoding');
      return result;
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
