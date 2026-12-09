import { describe, expect, it, vi } from 'vitest';

import type * as CodecsModule from '../src/core/codecs.js';
import { pngDetails } from '../src/core/probe.js';
import type * as ScoreModule from '../src/core/score.js';
import type { CompressResult } from '../src/core/types.js';
import { compress } from '../src/node/index.js';
import {
  codecs,
  hardForPalette,
  mulberry32,
  paint,
  photoLike,
  png16,
  toJpeg,
  toPng,
} from './helpers.js';

/** Makes every PNG the pipeline encodes larger than any source used here. */
const bloat = vi.hoisted(() => ({ png: false }));
vi.mock('../src/core/codecs.js', async (importOriginal) => {
  const original = await importOriginal<typeof CodecsModule>();
  const createCodecs: typeof original.createCodecs = (platform) => {
    const real = original.createCodecs(platform);
    return {
      ...real,
      async encodePng(image, options) {
        const bytes = await real.encodePng(image, options);
        if (!bloat.png) return bytes;
        // Bytes after IEND are ignored by decoders.
        const padded = new Uint8Array(bytes.length + 1_000_000);
        padded.set(bytes);
        return padded;
      },
    };
  };
  return { ...original, createCodecs };
});

const noise = (width: number, height: number) => {
  const random = mulberry32(11);
  return paint(width, height, () => [random() * 255, random() * 255, random() * 255, 255]);
};

describe('searchScore', () => {
  it('reports what the chosen quality scored', async () => {
    const smooth = paint(160, 120, (x, y) => [x, y * 2, 128, 255]);
    const result = await compress(await toPng(smooth), { format: 'jpeg' });
    expect(result.searchScore).toBeGreaterThanOrEqual(0.97);
    expect(result.searchScore).toBeLessThanOrEqual(1);
    expect(result.quality).toBeLessThan(95);
    expect(result.warnings).toEqual([]);
  });

  it.each(['jpeg', 'webp'] as const)('matches a re-score of the returned %s', async (format) => {
    // A small image is searched whole and at full resolution; for WebP (and
    // baseline JPEG) the trial encoder settings are the final ones too.
    const source = photoLike(160, 120);
    const result = await compress(await toPng(source), { format, effort: 'fast' });
    const { score } = await vi.importActual<typeof ScoreModule>('../src/core/score.js');
    const decoded =
      format === 'jpeg'
        ? await codecs.decodeJpeg(result.data)
        : await codecs.decodeWebp(result.data);
    expect(result.searchScore).toBe(score(source, decoded));
  });

  it('is absent without an automatic search', async () => {
    const png = await toPng(photoLike(160, 120));
    for (const options of [
      { format: 'jpeg', quality: 80 },
      { format: 'webp', quality: 80 },
      { format: 'webp', lossless: true },
      { colors: 16 },
      { lossless: true, maxWidth: 80 },
    ] as const) {
      const result = await compress(png, options);
      expect(result).not.toHaveProperty('searchScore');
      expect(result.warnings).toEqual([]);
    }
  });
});

describe('TARGET_NOT_REACHED', () => {
  it.each(['jpeg', 'webp'] as const)(
    'separates reaching the target at 95 from missing it (%s)',
    async (format) => {
      const png = await toPng(noise(160, 120));
      // An unreachable target shows what quality 95 scores on this image.
      const unreachable = await compress(png, { format, targetSsim: 1 });
      const atCap = unreachable.searchScore!;
      expect(unreachable.quality).toBe(95);
      expect(atCap).toBeLessThan(1);
      expect(unreachable.warnings).toEqual(['TARGET_NOT_REACHED']);

      // Exactly that score as the target: 95 is needed, and it is enough.
      const reached = await compress(png, { format, targetSsim: atCap });
      expect(reached.quality).toBe(95);
      expect(reached.searchScore).toBe(atCap);
      expect(reached.warnings).toEqual([]);

      // The smallest step above it is a miss again.
      const missed = await compress(png, { format, targetSsim: atCap + Number.EPSILON });
      expect(missed.quality).toBe(95);
      expect(missed.searchScore).toBe(atCap);
      expect(missed.warnings).toEqual(['TARGET_NOT_REACHED']);
    },
  );

  it('returns the same bytes as a fixed quality of 95', async () => {
    const png = await toPng(noise(160, 120));
    const auto = await compress(png, { format: 'webp', targetSsim: 1 });
    const fixed = await compress(png, { format: 'webp', quality: 95 });
    expect(auto.data).toEqual(fixed.data);
    expect(fixed.warnings).toEqual([]);
  });
});

describe('ORIGINAL_RETURNED', () => {
  const expectOriginal = (result: CompressResult, source: Uint8Array): void => {
    expect(result.data).toBe(source);
    expect(result.optimized).toBe(false);
    expect(result.warnings).toEqual(['ORIGINAL_RETURNED']);
    expect(result).not.toHaveProperty('searchScore');
    expect(result).not.toHaveProperty('quality');
  };

  it('is the only warning when the discarded candidate missed its target', async () => {
    // A low-quality JPEG: matching it "perfectly" takes quality 95, which is
    // far larger than the source and still short of the target.
    const source = await toJpeg(noise(160, 120), 30);
    expectOriginal(await compress(source, { targetSsim: 1 }), source);
    // The same search, kept because the format changes, does carry the warning.
    const kept = await compress(source, { targetSsim: 1, format: 'webp' });
    expect(kept.warnings).toEqual(['TARGET_NOT_REACHED']);
  });

  it('is the only warning when the discarded candidate had lost bit depth', async () => {
    const source = await png16(90, 60);
    bloat.png = true;
    try {
      const result = await compress(source);
      expectOriginal(result, source);
      expect(pngDetails(result.data).bitDepth).toBe(16);
      expect(result.lossless).toBe(true);
    } finally {
      bloat.png = false;
    }
  });

  it('means an explicit palette size was not applied', async () => {
    const source = await toPng(hardForPalette(64, 64));
    bloat.png = true;
    try {
      expectOriginal(await compress(source, { colors: 2 }), source);
    } finally {
      bloat.png = false;
    }
  });
});

describe('BIT_DEPTH_REDUCED', () => {
  it('flags every returned file that came from a 16-bit PNG through 8 bits', async () => {
    const source = await png16(90, 60);
    for (const options of [
      {},
      { lossless: true, maxWidth: 45 },
      { format: 'webp', lossless: true },
    ] as const) {
      const result = await compress(source, options);
      expect(result.warnings).toEqual(['BIT_DEPTH_REDUCED']);
      expect(result.lossless).toBe(false);
    }
    const both = await compress(source, { format: 'jpeg', targetSsim: 1 });
    expect(both.warnings).toEqual(['TARGET_NOT_REACHED', 'BIT_DEPTH_REDUCED']);
  });

  it('is absent when the 16-bit file is only recompressed, and for 8-bit sources', async () => {
    expect((await compress(await png16(90, 60), { lossless: true })).warnings).toEqual([]);
    const eightBit = await toPng(photoLike(90, 60));
    expect((await compress(eightBit, { lossless: true, maxWidth: 45 })).warnings).toEqual([]);
  });
});
