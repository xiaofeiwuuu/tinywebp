import { TO_LINEAR, fromLinear } from './srgb.js';
import type { RawImage } from './types.js';

/** How much of each source pixel falls into each output pixel along one axis. */
interface Spans {
  /** First source pixel of each output pixel. */
  start: Int32Array;
  /** Number of source pixels each output pixel touches. */
  count: Int32Array;
  /** Coverage weights, `stride` per output pixel, summing to the scale. */
  weight: Float32Array;
  stride: number;
}

function spans(source: number, target: number): Spans {
  const scale = source / target;
  const stride = Math.ceil(scale) + 1;
  const start = new Int32Array(target);
  const count = new Int32Array(target);
  const weight = new Float32Array(target * stride);
  for (let i = 0; i < target; i++) {
    const from = i * scale;
    const to = Math.min(source, (i + 1) * scale);
    const first = Math.floor(from);
    const last = Math.min(source, Math.ceil(to));
    start[i] = first;
    count[i] = last - first;
    for (let p = first; p < last; p++) {
      weight[i * stride + (p - first)] = Math.min(to, p + 1) - Math.max(from, p);
    }
  }
  return { start, count, weight, stride };
}

/**
 * Shrinks `image` to `width` × `height` by area averaging, in linear light
 * and premultiplied alpha: every output pixel is the mean of the source area
 * it covers, with partially covered source pixels weighted by their share.
 *
 * Used as a cheap first stage before the high-quality resampler when a large
 * image is reduced many times over. Because coverage is exact, no edge pixel
 * is dropped and none counts for more than its area.
 */
export function areaDownscale(image: RawImage, width: number, height: number): RawImage {
  if (width >= image.width && height >= image.height) return image;
  const { data } = image;
  const columns = spans(image.width, width);
  const rows = spans(image.height, height);
  const out = new Uint8ClampedArray(width * height * 4);
  const area = (image.width / width) * (image.height / height);
  for (let y = 0; y < height; y++) {
    const rowStart = rows.start[y];
    const rowCount = rows.count[y];
    for (let x = 0; x < width; x++) {
      const columnStart = columns.start[x];
      const columnCount = columns.count[x];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < rowCount; dy++) {
        const rowWeight = rows.weight[y * rows.stride + dy];
        let i = ((rowStart + dy) * image.width + columnStart) * 4;
        for (let dx = 0; dx < columnCount; dx++, i += 4) {
          const alpha = data[i + 3] * rowWeight * columns.weight[x * columns.stride + dx];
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
      out[o + 3] = a / area;
    }
  }
  return { data: out, width, height };
}
