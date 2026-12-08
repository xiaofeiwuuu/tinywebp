import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { Platform, RawImage, WasmAsset } from '../core/types.js';

const WASM_FILES: Record<WasmAsset, string> = {
  png: '@jsquash/png/codec/pkg/squoosh_png_bg.wasm',
  oxipng: '@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm',
  'jpeg-dec': '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm',
  'jpeg-enc': '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm',
  'webp-dec': '@jsquash/webp/codec/dec/webp_dec.wasm',
  'webp-enc': '@jsquash/webp/codec/enc/webp_enc.wasm',
  'webp-enc-simd': '@jsquash/webp/codec/enc/webp_enc_simd.wasm',
  resize: '@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm',
};

/**
 * The Emscripten codecs build their output with `new ImageData(...)`, a DOM
 * global Node lacks. Install a minimal stand-in when it is missing.
 */
function ensureImageData(): void {
  const scope = globalThis as { ImageData?: unknown };
  if (scope.ImageData !== undefined) return;
  scope.ImageData = class ImageData implements RawImage {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    readonly colorSpace = 'srgb';

    constructor(data: Uint8ClampedArray, width: number, height?: number) {
      this.data = data;
      this.width = width;
      this.height = height ?? data.length / 4 / width;
    }
  };
}

export const nodePlatform: Platform = {
  async loadWasm(asset) {
    ensureImageData();
    // Node's `fetch` cannot read file URLs, so compile the binaries from disk.
    const path = fileURLToPath(import.meta.resolve(WASM_FILES[asset]));
    return WebAssembly.compile(await readFile(path));
  },
};
