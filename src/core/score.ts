import { TO_LINEAR } from './srgb.js';
import { lumaSsim, toLuma } from './ssim.js';
import type { RawImage } from './types.js';

/**
 * The fidelity score used to steer compression: 0–1, 1 = identical.
 *
 * It is the lower of two views of the damage:
 *   - luma SSIM, which tracks blur, ringing, blocking and lost texture;
 *   - a colour term, which luma cannot see at all: overall hue shifts,
 *     desaturation and palette error.
 *
 * The colour term is the mean Oklab ΔE between 8×8 block means (computed in
 * linear light). It deliberately looks at broad colour drift only. Pooling
 * the worst blocks instead would mostly measure the edge bleeding of 4:2:0
 * chroma subsampling, which every JPEG/WebP has and no quality setting
 * removes: on real photos that drove the search to quality 90+ for files
 * 3–4× larger with no visible gain.
 *
 * {@link COLOR_WEIGHT} is calibrated on a small photo set so that ordinary
 * encodes (mean ΔE ≈ 0.003) are unaffected while a visible cast or an
 * undersized palette (mean ΔE ≳ 0.01) falls below the default target.
 */

const BLOCK = 8;
const COLOR_WEIGHT = 3.5;

/** Oklab (L, a, b) of each 8×8 block mean, transparency composited over mid-grey. */
function toOklabBlocks(image: RawImage): Float32Array {
  const { data, width } = image;
  const columns = Math.floor(width / BLOCK);
  const rows = Math.floor(image.height / BLOCK);
  const out = new Float32Array(columns * rows * 3);
  const samples = BLOCK * BLOCK;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < BLOCK; dy++) {
        let i = ((y * BLOCK + dy) * width + x * BLOCK) * 4;
        for (let dx = 0; dx < BLOCK; dx++, i += 4) {
          const alpha = data[i + 3];
          if (alpha === 255) {
            r += TO_LINEAR[data[i]];
            g += TO_LINEAR[data[i + 1]];
            b += TO_LINEAR[data[i + 2]];
          } else {
            const grey = 128 * (255 - alpha);
            r += TO_LINEAR[Math.round((data[i] * alpha + grey) / 255)];
            g += TO_LINEAR[Math.round((data[i + 1] * alpha + grey) / 255)];
            b += TO_LINEAR[Math.round((data[i + 2] * alpha + grey) / 255)];
          }
        }
      }
      r /= samples;
      g /= samples;
      b /= samples;
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
      const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
      const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      const o = (y * columns + x) * 3;
      out[o] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
      out[o + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
      out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    }
  }
  return out;
}

/** Mean Oklab ΔE between corresponding blocks. */
function colorError(a: Float32Array, b: Float32Array): number {
  const blocks = a.length / 3;
  if (blocks === 0) return 0;
  let total = 0;
  for (let o = 0; o < a.length; o += 3) {
    const dl = a[o] - b[o];
    const da = a[o + 1] - b[o + 1];
    const db = a[o + 2] - b[o + 2];
    total += Math.sqrt(dl * dl + da * da + db * db);
  }
  return total / blocks;
}

export type Scorer = (candidate: RawImage) => number;

/**
 * Prepares `reference` once and returns a function scoring candidates of the
 * same size against it. The quality search scores several candidates per
 * image, so the reference planes are worth caching.
 */
export function createScorer(reference: RawImage): Scorer {
  const { width, height } = reference;
  const luma = toLuma(reference);
  const blocks = toOklabBlocks(reference);
  return (candidate) => {
    if (candidate.width !== width || candidate.height !== height) {
      throw new RangeError('score: images must have identical dimensions');
    }
    const structure = lumaSsim(luma, toLuma(candidate), width, height);
    const color = 1 - COLOR_WEIGHT * colorError(blocks, toOklabBlocks(candidate));
    return Math.max(0, Math.min(structure, color));
  };
}

/** One-off score of `candidate` against `reference`. */
export const score = (reference: RawImage, candidate: RawImage): number =>
  createScorer(reference)(candidate);
