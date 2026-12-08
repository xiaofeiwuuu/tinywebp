import { TO_LINEAR, fromLinear } from './srgb.js';
import type { RawImage } from './types.js';

/**
 * Shrinks `image` by an integer factor with a box filter, averaging in linear
 * light and premultiplied alpha.
 *
 * Used as a cheap first stage before the high-quality resampler when a large
 * image is reduced many times over. Up to `factor - 1` trailing rows and
 * columns that do not fill a block are dropped.
 */
export function boxDownscale(image: RawImage, factor: number): RawImage {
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
          r += TO_LINEAR[data[i]] * alpha;
          g += TO_LINEAR[data[i + 1]] * alpha;
          b += TO_LINEAR[data[i + 2]] * alpha;
          a += alpha;
        }
      }
      if (a === 0) continue;
      const o = (y * width + x) * 4;
      out[o] = fromLinear(r / a);
      out[o + 1] = fromLinear(g / a);
      out[o + 2] = fromLinear(b / a);
      out[o + 3] = a / samples;
    }
  }
  return { data: out, width, height };
}
