import { describe, expect, it } from 'vitest';

import { searchQuality } from '../src/core/pipeline.js';
import { score } from '../src/core/score.js';
import type { RawImage } from '../src/core/types.js';
import { photoLike } from './helpers.js';

const source = photoLike(64, 64);

/** `source` with a fixed noise pattern scaled by `amount`: more is worse. */
function damaged(amount: number): RawImage {
  const data = new Uint8ClampedArray(source.data);
  for (let i = 0; i < data.length; i += 4) {
    const noise = (((i * 2654435761) >>> 24) / 255 - 0.5) * amount;
    data[i] += noise;
    data[i + 1] += noise;
    data[i + 2] += noise;
  }
  return { ...source, data };
}

/** Runs the search against a made-up codec: `damageAt(quality)` is its loss. */
async function search(targetSsim: number, damageAt: (quality: number) => number) {
  const tried: number[] = [];
  const result = await searchQuality(
    source,
    { targetSsim, signal: undefined },
    true,
    (_sample, quality) => {
      tried.push(quality);
      return Promise.resolve({
        bytes: new Uint8Array([quality]),
        decoded: damaged(damageAt(quality)),
      });
    },
  );
  return { ...result, tried };
}

const scoreAt = (damage: number): number => score(source, damaged(damage));

describe('searchQuality', () => {
  it('finds the lowest passing quality of a well-behaved codec', async () => {
    const damageAt = (quality: number): number => 100 - quality;
    const target = scoreAt(damageAt(80));
    const result = await search(target, damageAt);
    expect(result.quality).toBe(80);
    expect(result.score).toBe(target);
    expect([...result.data!]).toEqual([80]);
  });

  it('uses the top quality when the score keeps rising but never arrives', async () => {
    const result = await search(1, (quality) => 100 - quality);
    expect(result.quality).toBe(95);
    expect(result.tried).toEqual([77, 86, 91, 93, 94, 95]);
    expect(result.score).toBe(scoreAt(5));
  });

  it('accepts the top quality when only it reaches the target', async () => {
    const damageAt = (quality: number): number => 100 - quality;
    const result = await search(scoreAt(damageAt(95)), damageAt);
    expect(result.quality).toBe(95);
  });

  it('does not pay for the top quality when a lower one scored better', async () => {
    // A codec whose score barely moves, with 86 a hair ahead of the rest:
    // every trial misses, and 95 is no better than what was already tried.
    const damageAt = (quality: number): number => (quality === 86 ? 19 : 20);
    const result = await search(1, damageAt);
    expect(result.tried).toEqual([77, 86, 91, 93, 94, 95]);
    expect(result.quality).toBe(86);
    expect(result.score).toBe(scoreAt(19));
    expect([...result.data!]).toEqual([86]);
  });

  it('takes the cheapest of equally scored misses', async () => {
    const result = await search(1, () => 20);
    expect(result.quality).toBe(77);
    expect(result.score).toBe(scoreAt(20));
  });

  it('still prefers the top quality when it is strictly the best miss', async () => {
    const result = await search(1, (quality) => (quality === 95 ? 10 : 20));
    expect(result.quality).toBe(95);
  });

  it('omits the bytes when a trial is not the finished file', async () => {
    const result = await searchQuality(
      source,
      { targetSsim: 0.5, signal: undefined },
      false,
      (sample, quality) => Promise.resolve({ bytes: new Uint8Array([quality]), decoded: sample }),
    );
    expect(result.quality).toBe(60);
    expect(result).not.toHaveProperty('data');
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    const pending = searchQuality(
      source,
      { targetSsim: 1, signal: controller.signal },
      true,
      (_sample, quality) => {
        if (quality === 86) controller.abort();
        return Promise.resolve({ bytes: new Uint8Array(1), decoded: damaged(20) });
      },
    );
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
