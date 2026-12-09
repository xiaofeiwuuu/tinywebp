/**
 * Defects found by an external review of 0.1.1, each pinned by a test that
 * failed before the fix.
 */
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import { createCodecs } from '../src/core/codecs.js';
import { TinyWebpError } from '../src/core/errors.js';
import { applyOrientation } from '../src/core/orient.js';
import { createCompressor } from '../src/core/pipeline.js';
import { pngDetails } from '../src/core/probe.js';
import { quantize } from '../src/core/quantize.js';
import { areaDownscale } from '../src/core/resize.js';
import { score } from '../src/core/score.js';
import { ssim } from '../src/core/ssim.js';
import type { Platform, RawImage } from '../src/core/types.js';
import { compress, probe, toBlob } from '../src/node/index.js';
import { nodePlatform } from '../src/node/platform.js';
import {
  codecs,
  mulberry32,
  paint,
  photoLike,
  png16,
  toPng,
  withPngChunk,
  withPngOrientation,
} from './helpers.js';

const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof TinyWebpError ? error.code : `plain ${String(error)}`),
  );

const pixelAt = (image: RawImage, x: number, y: number): number[] => [
  ...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4),
];

describe('quantize: alpha extremes', () => {
  /** A few exactly opaque and exactly transparent pixels in translucent noise. */
  const speckled = (): RawImage => {
    const random = mulberry32(7);
    return paint(256, 256, (x, y) => {
      if (x < 2 && y < 2) return [200, 30, 30, 255];
      if (x > 253 && y > 253) return [10, 10, 10, 0];
      return [random() * 255, random() * 255, random() * 255, 1 + Math.floor(random() * 254)];
    });
  };

  it.each([16, 256])('keeps them exact when precision is reduced (%i colours)', (maxColors) => {
    // 65 000 distinct colours force the histogram below 8 bits per channel,
    // where the extremes used to be merged with their translucent neighbours.
    const source = speckled();
    for (const dither of [0, 1]) {
      const { image } = quantize(source, { maxColors, dither });
      expect(pixelAt(image, 0, 0)[3]).toBe(255);
      expect(pixelAt(image, 255, 255)[3]).toBe(0);
    }
  });

  it('keeps them exact through compress() with an explicit palette size', async () => {
    const result = await compress(await toPng(speckled()), { colors: 16 });
    const decoded = await codecs.decodePng(result.data);
    expect(result.lossless).toBe(false);
    expect(pixelAt(decoded, 0, 0)[3]).toBe(255);
    expect(pixelAt(decoded, 255, 255)[3]).toBe(0);
  });
});

describe('16-bit PNG', () => {
  it('stays 16-bit and lossless when only recompressed', async () => {
    const source = await png16(90, 60);
    const result = await compress(source, { lossless: true });
    expect(pngDetails(result.data).bitDepth).toBe(16);
    expect(result.lossless).toBe(true);
  });

  it('is not reported lossless once it has been reduced to 8 bits', async () => {
    const source = await png16(90, 60);
    const resized = await compress(source, { lossless: true, maxWidth: 45 });
    expect(pngDetails(resized.data).bitDepth).toBe(8);
    expect(resized.lossless).toBe(false);
    expect((await compress(source, { lossless: true, format: 'webp' })).lossless).toBe(false);
  });

  it('still reports 8-bit sources as lossless', async () => {
    const source = await toPng(photoLike(90, 60));
    expect((await compress(source, { lossless: true, maxWidth: 45 })).lossless).toBe(true);
    expect((await compress(source, { lossless: true, format: 'webp' })).lossless).toBe(true);
  });
});

describe('PNG orientation', () => {
  // 3×2, every pixel distinct: red = x, green = y.
  const tiny = paint(3, 2, (x, y) => [x * 100, y * 100, 0, 255]);
  const corners = (image: RawImage): number[][] => [
    pixelAt(image, 0, 0).slice(0, 2),
    pixelAt(image, image.width - 1, 0).slice(0, 2),
    pixelAt(image, 0, image.height - 1).slice(0, 2),
    pixelAt(image, image.width - 1, image.height - 1).slice(0, 2),
  ];
  // [top-left, top-right, bottom-left, bottom-right] of the upright image,
  // as (x, y) × 100 of the stored pixel that ends up there.
  const expected: Record<number, number[][]> = {
    1: [
      [0, 0],
      [200, 0],
      [0, 100],
      [200, 100],
    ],
    2: [
      [200, 0],
      [0, 0],
      [200, 100],
      [0, 100],
    ],
    3: [
      [200, 100],
      [0, 100],
      [200, 0],
      [0, 0],
    ],
    4: [
      [0, 100],
      [200, 100],
      [0, 0],
      [200, 0],
    ],
    5: [
      [0, 0],
      [0, 100],
      [200, 0],
      [200, 100],
    ],
    6: [
      [0, 100],
      [0, 0],
      [200, 100],
      [200, 0],
    ],
    7: [
      [200, 100],
      [200, 0],
      [0, 100],
      [0, 0],
    ],
    8: [
      [200, 0],
      [200, 100],
      [0, 0],
      [0, 100],
    ],
  };

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('applies orientation %i', (orientation) => {
    const upright = applyOrientation(tiny, orientation);
    expect([upright.width, upright.height]).toEqual(orientation >= 5 ? [2, 3] : [3, 2]);
    expect(corners(upright)).toEqual(expected[orientation]);
  });

  it('reads the orientation from an eXIf chunk', async () => {
    const png = await toPng(tiny);
    expect(pngDetails(png).orientation).toBe(1);
    expect(pngDetails(withPngOrientation(png, 6)).orientation).toBe(6);
  });

  it('turns the pixels when the output cannot carry the tag', async () => {
    const source = withPngOrientation(
      await toPng(paint(90, 60, (x, y) => [x * 2, y * 4, 0, 255])),
      6,
    );
    const webp = await compress(source, { format: 'webp', lossless: true });
    expect([webp.width, webp.height]).toEqual([60, 90]);
    const decoded = await codecs.decodeWebp(webp.data);
    // Upright top-left is the stored bottom-left.
    expect(pixelAt(decoded, 0, 0)).toEqual([0, 59 * 4, 0, 255]);

    const lossy = await compress(source, { colors: 8 });
    expect(await probe(lossy.data)).toMatchObject({ width: 60, height: 90 });
    expect(pngDetails(lossy.data).orientation).toBe(1);
  });

  it('keeps the tag when the file itself is recompressed', async () => {
    const source = withPngOrientation(await toPng(photoLike(90, 60)), 6);
    const result = await compress(source, { lossless: true });
    expect(pngDetails(result.data).orientation).toBe(6);
    expect([result.width, result.height]).toEqual([60, 90]);
  });

  it('applies size limits to the upright image', async () => {
    const source = withPngOrientation(await toPng(photoLike(90, 60)), 6);
    const result = await compress(source, { lossless: true, maxHeight: 45 });
    expect([result.width, result.height]).toEqual([30, 45]);
  });
});

describe('errors', () => {
  it('reports a side too long for the output format', async () => {
    const wide = await toPng(paint(16_384, 1, (x) => [x & 255, 0, 0, 255]));
    expect(await codeOf(compress(wide, { format: 'webp' }))).toBe('IMAGE_TOO_LARGE');
    expect((await compress(wide, { format: 'webp', maxWidth: 16_383 })).width).toBe(16_383);
  });

  it('reports a codec that fails to load as such, and recovers', async () => {
    let failures = 2; // PNG decoder, then PNG encoder
    const flaky: Platform = {
      loadWasm: (asset) =>
        failures-- > 0 ? Promise.reject(new Error('offline')) : nodePlatform.loadWasm(asset),
    };
    const compressor = createCompressor(flaky);
    const png = await toPng(photoLike(40, 30));
    expect(await codeOf(compressor.compress(png))).toBe('CODEC_LOAD_FAILED');
    expect(await codeOf(compressor.compress(png))).toBe('CODEC_LOAD_FAILED');
    expect((await compressor.compress(png)).format).toBe('png');
  });

  it.each(['jpeg', 'webp'] as const)('retries a %s codec after a failed load', async (format) => {
    let failing = true;
    const flaky: Platform = {
      loadWasm: (asset) =>
        failing ? Promise.reject(new Error('offline')) : nodePlatform.loadWasm(asset),
    };
    const flakyCodecs = createCodecs(flaky);
    const image = photoLike(40, 30);
    const encode = (): Promise<Uint8Array> =>
      format === 'jpeg'
        ? flakyCodecs.encodeJpeg(image, { quality: 80, mode: 'baseline', thorough: false })
        : flakyCodecs.encodeWebp(image, { quality: 80, lossless: false, method: 4 });
    expect(await codeOf(encode())).toBe('CODEC_LOAD_FAILED');
    failing = false;
    const bytes = await encode();
    expect((await probe(bytes)).format).toBe(format);
  });
});

describe('resizing', () => {
  it('never rounds past a fractional limit', async () => {
    const source = await toPng(paint(1000, 10, () => [9, 9, 9, 255]));
    expect((await compress(source, { maxWidth: 100.7 })).width).toBe(100);
  });

  it('keeps the last column of a small image', async () => {
    const source = await toPng(
      paint(9, 9, (x) => (x === 8 ? [255, 255, 255, 255] : [0, 0, 0, 255])),
    );
    const result = await compress(source, { maxWidth: 2, lossless: true });
    const decoded = await codecs.decodePng(result.data);
    expect(pixelAt(decoded, 1, 0)[0]).toBeGreaterThan(pixelAt(decoded, 0, 0)[0]);
  });

  it('weights every source pixel by the area it covers', () => {
    // 3 → 2: each output pixel covers 1.5 source pixels. In linear light,
    // [1, 0, 0] becomes [1/1.5, 0]: two thirds of full light is sRGB 213.
    const source = paint(3, 1, (x) => (x === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const result = areaDownscale(source, 2, 1);
    expect([pixelAt(result, 0, 0)[0], pixelAt(result, 1, 0)[0]]).toEqual([213, 0]);
    // The middle pixel is shared half and half: a third of full light each.
    const middle = areaDownscale(
      paint(3, 1, (x) => (x === 1 ? [255, 255, 255, 255] : [0, 0, 0, 255])),
      2,
      1,
    );
    expect(pixelAt(middle, 0, 0)[0]).toBe(pixelAt(middle, 1, 0)[0]);
    expect(pixelAt(middle, 0, 0)[0]).toBe(156);
  });

  it('keeps a one-pixel edge line at its true weight when shrinking a large image', async () => {
    // 0.1.1 dropped the line; 0.2.0 kept it but counted the one-pixel-wide
    // edge block as a whole pixel, turning near-black into mid-grey.
    const lined = paint(1001, 1001, (x) => (x === 1000 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const result = await compress(await toPng(lined), { maxWidth: 1, lossless: true });
    const [value] = pixelAt(await codecs.decodePng(result.data), 0, 0);
    const [lanczos] = pixelAt(await codecs.resize(lined, 1, 1), 0, 0);
    // One column in 1001 of full light is sRGB 3; Lanczos alone lands on 2.
    expect(value).toBeGreaterThan(0);
    expect(Math.abs(value - lanczos)).toBeLessThanOrEqual(3);
  });

  it('agrees with the resampler alone on a large photo-like image', async () => {
    const source = photoLike(1203, 901);
    const result = await compress(await toPng(source), { maxWidth: 100, lossless: true });
    const viaPipeline = await codecs.decodePng(result.data);
    const direct = await codecs.resize(source, 100, 75);
    expect([viaPipeline.width, viaPipeline.height]).toEqual([100, 75]);
    let worst = 0;
    for (let i = 0; i < direct.data.length; i++) {
      worst = Math.max(worst, Math.abs(direct.data[i] - viaPipeline.data[i]));
    }
    expect(worst).toBeLessThanOrEqual(4);
  });
});

describe('scoring blind spots', () => {
  it('sees changes in the last row and column', () => {
    const before = paint(9, 9, () => [50, 50, 50, 255]);
    const after = paint(9, 9, (x, y) =>
      x === 8 || y === 8 ? [255, 255, 255, 255] : [50, 50, 50, 255],
    );
    expect(ssim(before, after)).toBeLessThan(0.9);
    expect(score(before, after)).toBeLessThan(0.9);
  });

  it('sees a mid-grey area turning transparent', () => {
    const solid = paint(32, 32, () => [128, 128, 128, 255]);
    const clear = paint(32, 32, () => [128, 128, 128, 0]);
    expect(score(solid, clear)).toBeLessThan(0.9);
    expect(score(clear, solid)).toBeLessThan(0.9);
    expect(score(clear, clear)).toBe(1);
  });
});

describe('inputs', () => {
  it('accepts typed arrays and buffers from another realm', async () => {
    const png = await toPng(photoLike(40, 30));
    const foreignArray = runInNewContext('new Uint8Array(bytes)', {
      bytes: [...png],
    }) as Uint8Array;
    expect(foreignArray instanceof Uint8Array).toBe(false);
    expect(await probe(foreignArray)).toMatchObject({ format: 'png', width: 40, height: 30 });
    expect((await compress(foreignArray, { format: 'webp' })).format).toBe('webp');
    const foreignBuffer = runInNewContext('new Uint8Array(bytes).buffer', {
      bytes: [...png],
    }) as ArrayBuffer;
    expect(foreignBuffer instanceof ArrayBuffer).toBe(false);
    expect((await probe(foreignBuffer)).format).toBe('png');
  });

  it('still rejects things that are not image bytes', async () => {
    expect(await codeOf(probe('nope' as unknown as Uint8Array))).toBe('INVALID_OPTIONS');
    expect(await codeOf(compress({} as unknown as Uint8Array))).toBe('INVALID_OPTIONS');
  });

  it('reads only the head of a Blob to probe it', async () => {
    const random = mulberry32(3);
    const noise = paint(400, 400, () => [random() * 255, random() * 255, random() * 255, 255]);
    const blob = new Blob([(await toPng(noise)) as unknown as BlobPart]);
    expect(blob.size).toBeGreaterThan(300 * 1024);
    const whole = vi.spyOn(blob, 'arrayBuffer');
    expect(await probe(blob)).toMatchObject({ format: 'png', width: 400, height: 400 });
    expect(whole).not.toHaveBeenCalled();
  });

  it('finds a JPEG header that sits behind a lot of metadata', async () => {
    const jpeg = await codecs.encodeJpeg(photoLike(64, 48), {
      quality: 80,
      mode: 'baseline',
      thorough: false,
    });
    // Six maximal APP15 segments push the frame header past the probed head.
    const segment = new Uint8Array(2 + 65_535);
    segment.set([0xff, 0xef, 0xff, 0xff]);
    const padded = Buffer.concat([
      jpeg.subarray(0, 2),
      ...Array<Uint8Array>(6).fill(segment),
      jpeg.subarray(2),
    ]);
    expect(await probe(new Blob([padded as unknown as BlobPart]))).toMatchObject({
      format: 'jpeg',
      width: 64,
      height: 48,
    });
  });
});

describe('probe: partial reads', () => {
  const filler = new Uint8Array(300 * 1024).fill(65);

  it('gives the same answer for a Blob as for its bytes', async () => {
    const still = withPngChunk(await toPng(photoLike(40, 30)), 'tEXt', filler);
    // An (empty) acTL after the bulky text chunk, as in an APNG with metadata.
    const animated = withPngChunk(
      withPngChunk(await toPng(photoLike(40, 30)), 'acTL', new Uint8Array(8)),
      'tEXt',
      filler,
    );
    for (const [file, expected] of [
      [still, false],
      [animated, true],
    ] as const) {
      expect((await probe(file)).animated).toBe(expected);
      expect(await probe(new Blob([file as unknown as BlobPart]))).toEqual(await probe(file));
    }
    expect(await codeOf(compress(new Blob([animated as unknown as BlobPart])))).toBe(
      'UNSUPPORTED_ANIMATION',
    );
  });

  it('still reports a genuinely truncated file', async () => {
    const png = withPngChunk(await toPng(photoLike(40, 30)), 'tEXt', filler);
    const cut = png.slice(0, 280 * 1024); // ends inside the text chunk
    expect(await codeOf(probe(new Blob([cut as unknown as BlobPart])))).toBe('resolved');
    expect(await codeOf(compress(cut))).toBe('INVALID_IMAGE');
  });
});

describe('JPEG limits', () => {
  it('rejects a side beyond what the encoder accepts before encoding', async () => {
    const strip = (width: number) => toPng(paint(width, 1, () => [9, 9, 9, 255]));
    const fits = await compress(await strip(65_500), { format: 'jpeg', quality: 80 });
    expect(fits.width).toBe(65_500);
    const tooWide = compress(await strip(65_501), { format: 'jpeg', quality: 80 });
    expect(await codeOf(tooWide)).toBe('IMAGE_TOO_LARGE');
  });

  it('names an unsupported colour space instead of calling the file corrupt', async () => {
    // 16×12 CMYK JPEG written by ImageMagick.
    const cmyk = Buffer.from(
      '/9j/7gAOQWRvYmUAZAAAAAAC/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/9sAQwEODg4TERMmFRUmTzUtNU9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09P/8AAFAgADAAQBAEiAAIRAQMRAQQiAP/EABYAAQEBAAAAAAAAAAAAAAAAAAAFBv/EABwQAAEEAwEAAAAAAAAAAAAAAAACAwRSEhMVkf/EABUBAQEAAAAAAAAAAAAAAAAAAAUG/8QAGREAAgMBAAAAAAAAAAAAAAAAABYCBFFS/9oADgQBAAIRAxEEAAA/ALOblFeDNyivC/obqNDdSVYLWgS7Ho0fek0WO9Jos0HOjUHOjUP/2Q==',
      'base64',
    );
    expect(await probe(cmyk)).toMatchObject({ format: 'jpeg', width: 16, height: 12 });
    const error: unknown = await compress(cmyk, { format: 'webp' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TinyWebpError);
    expect((error as TinyWebpError).code).toBe('UNSUPPORTED_FORMAT');
    expect((error as TinyWebpError).message).toMatch(/CMYK/);
  });
});

describe('metadata', () => {
  it('drops text chunks when pixels are re-encoded', async () => {
    const comment = new TextEncoder().encode('Comment\0secret-note');
    const source = withPngChunk(await toPng(photoLike(64, 48)), 'tEXt', comment);
    const result = await compress(source, { format: 'webp' });
    expect(Buffer.from(result.data).includes('secret-note')).toBe(false);
  });
});

describe('toBlob', () => {
  it('wraps the bytes with the right type', async () => {
    const result = await compress(await toPng(photoLike(40, 30)), { format: 'webp' });
    const blob = toBlob(result);
    expect(blob.type).toBe('image/webp');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(result.data);
    expect(await probe(blob)).toMatchObject({ format: 'webp', width: 40, height: 30 });
  });

  it('copies bytes that live in shared memory, which a Blob cannot hold', async () => {
    const png = await toPng(photoLike(40, 30));
    const shared = new Uint8Array(new SharedArrayBuffer(png.length));
    shared.set(png);
    const blob = toBlob({ data: shared, mimeType: 'image/png' });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(png);
  });
});
