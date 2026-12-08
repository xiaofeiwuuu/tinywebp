import type { Platform, RawImage, WasmAsset } from './types.js';

/**
 * Lazy wrappers around the jSquash WASM codecs.
 *
 * Each codec module is imported and instantiated on first use, so a caller
 * that only ever writes WebP never loads the PNG or JPEG encoders.
 */

export interface JpegEncodeOptions {
  quality: number;
}

export interface WebpEncodeOptions {
  quality: number;
  lossless: boolean;
}

export interface Codecs {
  decodePng(bytes: Uint8Array): Promise<RawImage>;
  decodeJpeg(bytes: Uint8Array): Promise<RawImage>;
  decodeWebp(bytes: Uint8Array): Promise<RawImage>;
  encodeJpeg(image: RawImage, options: JpegEncodeOptions): Promise<Uint8Array>;
  encodeWebp(image: RawImage, options: WebpEncodeOptions): Promise<Uint8Array>;
  /**
   * Losslessly encodes raw pixels as the smallest PNG oxipng can find.
   * With `exact: false` the RGB of fully transparent pixels may be rewritten
   * (invisible, and smaller); `exact: true` preserves every byte.
   */
  encodePng(image: RawImage, options: { exact: boolean }): Promise<Uint8Array>;
  /** Losslessly recompresses an existing PNG file, keeping its bit depth. */
  optimisePng(bytes: Uint8Array): Promise<Uint8Array>;
  resize(image: RawImage, width: number, height: number): Promise<RawImage>;
}

/** jSquash `init` functions accept a precompiled module; their typings vary. */
type Init = (module?: WebAssembly.Module) => unknown;

const OXIPNG_LEVEL = 2;

/** Copies into a standalone ArrayBuffer, as the Emscripten bindings require. */
const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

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
  const start = async (init: Init, asset: WasmAsset): Promise<void> => {
    await init(await platform.loadWasm(asset));
  };

  const png = once(async () => {
    const module = await import('@jsquash/png/decode.js');
    await start(module.init, 'png');
    return module;
  });

  const oxipng = once(async () => {
    const module = await import('@jsquash/oxipng/optimise.js');
    // Call the bindings directly: the package's own wrapper tells raw pixels
    // from file bytes with `instanceof ImageData`, which Node does not have.
    return module.init(await platform.loadWasm('oxipng'));
  });

  const jpegDecoder = once(async () => {
    const module = await import('@jsquash/jpeg/decode.js');
    await start(module.init as Init, 'jpeg-dec');
    return module.default;
  });

  const jpegEncoder = once(async () => {
    const module = await import('@jsquash/jpeg/encode.js');
    await start(module.init as Init, 'jpeg-enc');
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
    const module = await import('@jsquash/resize');
    await start(module.initResize, 'resize');
    return module.default;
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
    async encodeJpeg(image, { quality }) {
      const encode = await jpegEncoder();
      return new Uint8Array(await encode(asImageData(image), { quality }));
    },
    async encodeWebp(image, { quality, lossless }) {
      const encode = await webpEncoder();
      const options = lossless ? { lossless: 1, quality: 75, exact: 1 } : { quality, method: 4 };
      return new Uint8Array(await encode(asImageData(image), options));
    },
    async encodePng(image, { exact }) {
      const { optimise_raw } = await oxipng();
      return optimise_raw(image.data, image.width, image.height, OXIPNG_LEVEL, false, !exact);
    },
    async optimisePng(bytes) {
      const { optimise } = await oxipng();
      return optimise(bytes, OXIPNG_LEVEL, false, false);
    },
    async resize(image, width, height) {
      const resize = await resizer();
      return resize(asImageData(image), { width, height });
    },
  };
}
