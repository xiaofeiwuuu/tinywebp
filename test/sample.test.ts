import { describe, expect, it } from 'vitest';

import { downscale, sampleForSearch } from '../src/core/sample.js';
import type { RawImage } from '../src/core/types.js';

/** An image whose red channel encodes the column and green the row (mod 256). */
function coordinates(width: number, height: number): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data.set([x % 256, y % 256, 0, 255], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

describe('sampleForSearch', () => {
  it('searches small images whole at full scale', () => {
    const image = coordinates(1000, 800);
    expect(sampleForSearch(image)).toEqual({ image, scale: 1 });
  });

  it('takes a 4×4 mosaic of 256 px tiles from mid-sized images', () => {
    const { image, scale } = sampleForSearch(coordinates(2880, 1800));
    expect(scale).toBe(1);
    expect([image.width, image.height]).toEqual([1024, 1024]);
  });

  it('scores large photos at a reduced scale with proportionally larger tiles', () => {
    const { image, scale } = sampleForSearch(coordinates(6000, 4000));
    expect(scale).toBe(2);
    expect([image.width, image.height]).toEqual([1024, 1024]);
    expect(sampleForSearch(coordinates(9000, 6000)).scale).toBe(3);
    expect(sampleForSearch(coordinates(40000, 1000)).scale).toBe(4);
  });

  it('copies tiles from inside the source, aligned to 16 px', () => {
    const { image } = sampleForSearch(coordinates(2880, 1800));
    // Top-left pixel of the first tile: its source coordinates are recoverable.
    expect(image.data[0] % 16).toBe(0);
    expect(image.data[1] % 16).toBe(0);
    // Within a tile, columns advance by one source pixel.
    expect(image.data[4]).toBe(image.data[0] + 1);
  });

  it('falls back to the whole image when it is thinner than one tile', () => {
    const image = coordinates(8000, 200);
    const sample = sampleForSearch(image);
    expect(sample.image).toBe(image);
    expect(sample.scale).toBe(3);
  });

  it('never downscales a thin image below what scoring needs', () => {
    expect(sampleForSearch(coordinates(6000, 1)).scale).toBe(1);
    expect(sampleForSearch(coordinates(6000, 40)).scale).toBe(2);
  });
});

describe('downscale', () => {
  it('returns the input untouched at factor 1', () => {
    const image = coordinates(5, 5);
    expect(downscale(image, 1)).toBe(image);
  });

  it('averages each block and drops incomplete edges', () => {
    const image: RawImage = {
      width: 5,
      height: 2,
      // prettier-ignore
      data: new Uint8ClampedArray([
        10, 0, 0, 255,  30, 0, 0, 255,  100, 100, 100, 255,  100, 100, 100, 255,  9, 9, 9, 255,
        20, 0, 0, 255,  40, 0, 0, 255,  100, 100, 100, 255,  100, 100, 100, 255,  9, 9, 9, 255,
      ]),
    };
    const result = downscale(image, 2);
    expect([result.width, result.height]).toEqual([2, 1]);
    expect([...result.data]).toEqual([25, 0, 0, 255, 100, 100, 100, 255]);
  });

  it('weights colour by alpha so transparent pixels do not darken edges', () => {
    const image: RawImage = {
      width: 2,
      height: 2,
      // prettier-ignore
      data: new Uint8ClampedArray([
        200, 100, 50, 255,  0, 0, 0, 0,
        200, 100, 50, 255,  0, 0, 0, 0,
      ]),
    };
    expect([...downscale(image, 2).data]).toEqual([200, 100, 50, 128]);
  });

  it('keeps fully transparent blocks transparent', () => {
    const image: RawImage = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
    expect([...downscale(image, 2).data]).toEqual([0, 0, 0, 0]);
  });
});
