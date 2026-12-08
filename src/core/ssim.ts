import type { RawImage } from './types.js';

const WINDOW = 8;
const STEP = 4;
const C1 = (0.01 * 255) ** 2;
const C2 = (0.03 * 255) ** 2;
/**
 * Share of windows, worst first, that make up the score. A plain mean lets
 * large flat areas (which always score 1) hide damage around text and edges.
 */
const WORST_SHARE = 0.25;

/**
 * Luma plane with transparency composited over mid-grey, so that changes in
 * either colour or alpha show up as luma differences.
 */
export function toLuma(image: RawImage): Float32Array {
  const { data } = image;
  const luma = new Float32Array(data.length >> 2);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const alpha = data[i + 3] / 255;
    const y = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    luma[p] = y * alpha + 128 * (1 - alpha);
  }
  return luma;
}

/**
 * Structural similarity of two equally sized images, 0–1 (1 = identical).
 *
 * Computed over 8×8 luma windows on a 4-pixel grid and pooled as the mean of
 * the worst {@link WORST_SHARE} of windows, so the score tracks the most
 * visibly degraded regions rather than the image-wide average.
 */
export function ssim(reference: RawImage, candidate: RawImage): number {
  const { width, height } = reference;
  if (candidate.width !== width || candidate.height !== height) {
    throw new RangeError('ssim: images must have identical dimensions');
  }
  return lumaSsim(toLuma(reference), toLuma(candidate), width, height);
}

/** {@link ssim} on two precomputed luma planes of `width` × `height`. */
export function lumaSsim(a: Float32Array, b: Float32Array, width: number, height: number): number {
  const windowWidth = Math.min(WINDOW, width);
  const windowHeight = Math.min(WINDOW, height);
  const samples = windowWidth * windowHeight;

  const columns = Math.floor((width - windowWidth) / STEP) + 1;
  const rows = Math.floor((height - windowHeight) / STEP) + 1;
  const scores = new Float32Array(columns * rows);
  let windows = 0;
  for (let y = 0; y + windowHeight <= height; y += STEP) {
    for (let x = 0; x + windowWidth <= width; x += STEP) {
      let sumA = 0;
      let sumB = 0;
      let sumAA = 0;
      let sumBB = 0;
      let sumAB = 0;
      for (let dy = 0; dy < windowHeight; dy++) {
        const row = (y + dy) * width + x;
        for (let dx = 0; dx < windowWidth; dx++) {
          const va = a[row + dx];
          const vb = b[row + dx];
          sumA += va;
          sumB += vb;
          sumAA += va * va;
          sumBB += vb * vb;
          sumAB += va * vb;
        }
      }
      const meanA = sumA / samples;
      const meanB = sumB / samples;
      const varianceA = sumAA / samples - meanA * meanA;
      const varianceB = sumBB / samples - meanB * meanB;
      const covariance = sumAB / samples - meanA * meanB;
      scores[windows++] =
        ((2 * meanA * meanB + C1) * (2 * covariance + C2)) /
        ((meanA * meanA + meanB * meanB + C1) * (varianceA + varianceB + C2));
    }
  }

  scores.sort();
  const pooled = Math.max(1, Math.ceil(windows * WORST_SHARE));
  let total = 0;
  for (let i = 0; i < pooled; i++) total += scores[i];
  return total / pooled;
}
