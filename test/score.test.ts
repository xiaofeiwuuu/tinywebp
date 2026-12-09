import { describe, expect, it } from 'vitest';

import { areaDownscale } from '../src/core/resize.js';
import { createScorer, score } from '../src/core/score.js';
import { ssim } from '../src/core/ssim.js';
import type { RawImage } from '../src/core/types.js';
import { photoLike } from './helpers.js';

const mapPixels = (
  image: RawImage,
  fn: (r: number, g: number, b: number) => [number, number, number],
): RawImage => {
  const data = new Uint8ClampedArray(image.data);
  for (let i = 0; i < data.length; i += 4) data.set(fn(data[i], data[i + 1], data[i + 2]), i);
  return { ...image, data };
};

/** Mixes each pixel towards its own grey level, leaving luma untouched. */
const desaturate = (image: RawImage, amount: number): RawImage =>
  mapPixels(image, (r, g, b) => {
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    return [r + (y - r) * amount, g + (y - g) * amount, b + (y - b) * amount];
  });

describe('score', () => {
  const source = photoLike(128, 128);

  it('is 1 for identical images', () => {
    expect(score(source, source)).toBe(1);
  });

  it('sees colour loss that luma SSIM is blind to', () => {
    const washedOut = desaturate(source, 0.5);
    expect(ssim(source, washedOut)).toBeGreaterThan(0.99);
    expect(score(source, washedOut)).toBeLessThan(0.97);
    expect(score(source, desaturate(source, 1))).toBeLessThan(score(source, washedOut));
  });

  it('sees a colour cast', () => {
    const tinted = mapPixels(source, (r, g, b) => [r + 12, g, b - 12]);
    expect(score(source, tinted)).toBeLessThan(0.97);
  });

  it('still follows luma SSIM for structural damage', () => {
    const noisy = mapPixels(source, (r, g, b) => {
      const n = ((r * 7 + g * 13) % 17) - 8;
      return [r + n, g + n, b + n];
    });
    expect(score(source, noisy)).toBeCloseTo(ssim(source, noisy), 2);
    expect(score(source, noisy)).toBeLessThan(1);
  });

  it('reuses one prepared reference for many candidates', () => {
    const scorer = createScorer(source);
    const washedOut = desaturate(source, 0.5);
    expect(scorer(source)).toBe(1);
    expect(scorer(washedOut)).toBe(score(source, washedOut));
    expect(scorer(source)).toBe(1);
  });

  it('rejects mismatched dimensions', () => {
    expect(() => score(source, photoLike(64, 128))).toThrow(RangeError);
  });

  it('never goes negative', () => {
    const inverted = mapPixels(source, (r, g, b) => [255 - r, 255 - g, 255 - b]);
    expect(score(source, inverted)).toBeGreaterThanOrEqual(0);
  });
});

describe('areaDownscale', () => {
  it('returns the input untouched when nothing shrinks', () => {
    expect(areaDownscale(source1x1(), 1, 1)).toEqual(source1x1());
  });

  it('averages in linear light, not in sRGB values', () => {
    // A black/white checker averages to 50% light, which is sRGB 188, not 128.
    const data = new Uint8ClampedArray([
      0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255,
    ]);
    const result = areaDownscale({ data, width: 2, height: 2 }, 1, 1);
    expect([...result.data]).toEqual([188, 188, 188, 255]);
  });

  it('keeps flat colours exact', () => {
    const data = new Uint8ClampedArray(5 * 4 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([37, 142, 201, 255], i);
    const result = areaDownscale({ data, width: 5, height: 4 }, 3, 2);
    expect([result.width, result.height]).toEqual([3, 2]);
    expect([...result.data.subarray(0, 4)]).toEqual([37, 142, 201, 255]);
    expect([...result.data.subarray(8, 12)]).toEqual([37, 142, 201, 255]);
  });

  it('ignores the colour of transparent pixels', () => {
    const data = new Uint8ClampedArray([
      200, 100, 50, 255, 0, 255, 0, 0, 200, 100, 50, 255, 0, 255, 0, 0,
    ]);
    expect([...areaDownscale({ data, width: 2, height: 2 }, 1, 1).data]).toEqual([
      200, 100, 50, 128,
    ]);
  });
});

function source1x1(): RawImage {
  return { data: new Uint8ClampedArray([1, 2, 3, 4]), width: 1, height: 1 };
}
