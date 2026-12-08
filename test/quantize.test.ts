import { describe, expect, it } from 'vitest';

import { hasAtMostColors, quantize } from '../src/core/quantize.js';
import { ssim } from '../src/core/ssim.js';
import { countColors, flatColors, photoLike, withAlphaRamp } from './helpers.js';

describe('quantize', () => {
  it.each([256, 64, 8, 2])('uses at most %i colours', (maxColors) => {
    for (const dither of [0, 1]) {
      const { image, colors } = quantize(photoLike(128, 128), { maxColors, dither });
      expect(countColors(image)).toBeLessThanOrEqual(maxColors);
      expect(colors).toBe(countColors(image));
    }
  });

  it('reproduces flat colours a few levels apart exactly', () => {
    // Regression: bucketing colours at reduced precision merged near-identical
    // dark UI colours and shifted whole regions.
    const source = flatColors(128, 128);
    const { image } = quantize(source, { maxColors: 256, dither: 1 });
    expect(image.data).toEqual(source.data);
  });

  it('stays close to the source at 256 colours', () => {
    const source = photoLike(256, 256);
    const plain = quantize(source, { maxColors: 256, dither: 0 }).image;
    const coarse = quantize(source, { maxColors: 8, dither: 0 }).image;
    expect(ssim(source, plain)).toBeGreaterThan(0.9);
    expect(ssim(source, plain)).toBeGreaterThan(ssim(source, coarse));
  });

  it('keeps fully transparent pixels fully transparent', () => {
    const source = withAlphaRamp(photoLike(64, 64));
    const { image } = quantize(source, { maxColors: 32, dither: 1 });
    for (let y = 0; y < 64; y++) expect(image.data[y * 64 * 4 + 3]).toBe(0);
  });

  it('keeps opaque pixels opaque even when nearly everything is translucent', () => {
    const width = 100;
    const data = new Uint8ClampedArray(width * width * 4);
    for (let i = 0; i < data.length; i += 4) {
      data.set([(i * 7) % 256, (i * 13) % 256, (i * 29) % 256, 100 + ((i / 4) % 100)], i);
    }
    data.set([255, 0, 0, 255], 0);
    data.set([255, 0, 0, 255], 5000 * 4);
    for (const maxColors of [256, 2]) {
      for (const dither of [0, 1]) {
        const { image } = quantize({ data, width, height: width }, { maxColors, dither });
        expect(image.data[3]).toBe(255);
        expect(image.data[5000 * 4 + 3]).toBe(255);
      }
    }
  });

  it('does not modify its input', () => {
    const source = photoLike(32, 32);
    const copy = new Uint8ClampedArray(source.data);
    quantize(source, { maxColors: 4, dither: 1 });
    expect(source.data).toEqual(copy);
  });
});

describe('hasAtMostColors', () => {
  it('counts distinct RGBA values', () => {
    const image = flatColors(64, 64);
    expect(hasAtMostColors(image, 4)).toBe(true);
    expect(hasAtMostColors(image, 3)).toBe(false);
  });
});

describe('ssim', () => {
  it('is 1 for identical images and drops as noise grows', () => {
    const source = photoLike(128, 128);
    const noisy = (amount: number) => {
      const data = new Uint8ClampedArray(source.data);
      for (let i = 0; i < data.length; i += 4) data[i + 1] += (i % 7) * amount;
      return { ...source, data };
    };
    expect(ssim(source, source)).toBe(1);
    expect(ssim(source, noisy(2))).toBeLessThan(1);
    expect(ssim(source, noisy(8))).toBeLessThan(ssim(source, noisy(2)));
  });

  it('notices alpha-only changes', () => {
    const source = photoLike(64, 64);
    expect(ssim(source, withAlphaRamp(source))).toBeLessThan(0.99);
  });

  it('rejects mismatched dimensions', () => {
    expect(() => ssim(photoLike(8, 8), photoLike(8, 16))).toThrow(RangeError);
  });
});
