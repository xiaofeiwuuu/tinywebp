import type { RawImage } from './types.js';

const BASE_TILE = 256;
/** Images at or below this size are searched whole. */
const FULL_SEARCH_PIXELS = 1_500_000;
const MAX_TILES_PER_AXIS = 4;
/**
 * Long side, in pixels, at which an image is assumed to be viewed 1:1.
 * Larger images are judged after downscaling towards this size, because
 * nobody inspects a 24-megapixel photo pixel by pixel and holding per-pixel
 * sensor noise to the SSIM target would triple the file size for nothing.
 */
const REFERENCE_LONG_SIDE = 3000;
const MAX_SCALE = 4;
/** Shortest side, in pixels, an image may have after downscaling. */
const MIN_SCORED_SIDE = 16;

/** A stand-in for a full image during the quality search. */
export interface SearchSample {
  /** Full-resolution pixels to run through the codec. */
  image: RawImage;
  /** Box-downscale factor to apply to both sides before scoring. */
  scale: number;
}

/**
 * Picks what the quality search encodes and at what scale it is scored.
 *
 * Compression artefacts are local, so a mosaic of full-resolution tiles taken
 * on an even grid predicts the quality/SSIM curve of the whole image at a
 * bounded cost. Tile origins are aligned to 16 px to match JPEG MCU blocks.
 */
export function sampleForSearch(image: RawImage): SearchSample {
  const { data, width, height } = image;
  const longSide = Math.max(width, height);
  // Never shrink a thin image below what an SSIM window needs.
  const maxScale = Math.min(MAX_SCALE, Math.floor(Math.min(width, height) / MIN_SCORED_SIDE));
  const scale = Math.max(1, Math.min(maxScale, Math.round(longSide / REFERENCE_LONG_SIDE)));
  if (scale === 1 && width * height <= FULL_SEARCH_PIXELS) return { image, scale };

  // Tiles grow with the scale so each still covers 256 px once downscaled;
  // fewer of them are taken to keep the encoded area roughly constant.
  const tile = BASE_TILE * scale;
  const perAxis = Math.max(2, Math.round(MAX_TILES_PER_AXIS / scale));
  const columns = Math.min(perAxis, Math.floor(width / tile));
  const rows = Math.min(perAxis, Math.floor(height / tile));
  if (columns === 0 || rows === 0) return { image, scale };

  const out = new Uint8ClampedArray(columns * tile * rows * tile * 4);
  const outStride = columns * tile * 4;
  for (let row = 0; row < rows; row++) {
    const sourceY = Math.floor((((row + 0.5) * height) / rows - tile / 2) / 16) * 16;
    for (let column = 0; column < columns; column++) {
      const sourceX = Math.floor((((column + 0.5) * width) / columns - tile / 2) / 16) * 16;
      for (let y = 0; y < tile; y++) {
        const from = ((sourceY + y) * width + sourceX) * 4;
        const to = (row * tile + y) * outStride + column * tile * 4;
        out.set(data.subarray(from, from + tile * 4), to);
      }
    }
  }
  return { image: { data: out, width: columns * tile, height: rows * tile }, scale };
}

/**
 * Box-filters `image` down by an integer factor, averaging in premultiplied
 * alpha. Rows and columns that do not fill a whole block are dropped.
 */
export function downscale(image: RawImage, factor: number): RawImage {
  if (factor <= 1) return image;
  const { data } = image;
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const out = new Uint8ClampedArray(width * height * 4);
  const samples = factor * factor;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < factor; dy++) {
        let i = ((y * factor + dy) * image.width + x * factor) * 4;
        for (let dx = 0; dx < factor; dx++, i += 4) {
          const alpha = data[i + 3];
          r += data[i] * alpha;
          g += data[i + 1] * alpha;
          b += data[i + 2] * alpha;
          a += alpha;
        }
      }
      const o = (y * width + x) * 4;
      if (a > 0) {
        out[o] = r / a;
        out[o + 1] = g / a;
        out[o + 2] = b / a;
        out[o + 3] = a / samples;
      }
    }
  }
  return { data: out, width, height };
}
