import { describe, expect, it } from 'vitest';

// These tests exercise the published build (`pnpm build` runs first): package
// exports, WASM resolution from `dist/`, and real worker threads.
import { compress, TinyWebpError } from 'tinywebp';
import { createWorkerPool } from 'tinywebp/worker';

import { photoLike, toPng } from './helpers.js';

describe('built package', () => {
  it('compresses in worker threads with the same result as inline', async () => {
    const png = await toPng(photoLike(200, 150));
    const pool = createWorkerPool({ size: 2 });
    try {
      const [inline, first, second] = await Promise.all([
        compress(png, { format: 'webp' }),
        pool.compress(png, { format: 'webp' }),
        pool.compress(png, { format: 'jpeg', quality: 80 }),
      ]);
      expect(first.data).toEqual(inline.data);
      expect(first.quality).toBe(inline.quality);
      expect(second.format).toBe('jpeg');
      // The caller's buffer must still be usable after posting it.
      expect(png.byteLength).toBeGreaterThan(0);
    } finally {
      pool.terminate();
    }
  });

  it('leaves a Node Buffer input intact after a worker compresses it', async () => {
    const buffer = Buffer.from(await toPng(photoLike(200, 150)));
    const before = Buffer.from(buffer);
    const pool = createWorkerPool({ size: 1 });
    try {
      const result = await pool.compress(buffer, { format: 'webp' });
      expect(result.format).toBe('webp');
      expect(buffer.equals(before)).toBe(true);
    } finally {
      pool.terminate();
    }
  });

  it('carries typed errors across the thread boundary', async () => {
    const pool = createWorkerPool({ size: 1 });
    try {
      const error: unknown = await pool.compress(new Uint8Array(64)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TinyWebpError);
      expect((error as TinyWebpError).code).toBe('UNSUPPORTED_FORMAT');
    } finally {
      pool.terminate();
    }
  });

  it('rejects options that cannot cross the thread boundary and keeps working', async () => {
    const png = await toPng(photoLike(64, 64));
    const pool = createWorkerPool({ size: 1 });
    try {
      const unsendable = { hook: () => undefined } as unknown as { quality: number };
      const error: unknown = await pool.compress(png, unsendable).catch((e: unknown) => e);
      expect((error as TinyWebpError).code).toBe('INVALID_OPTIONS');
      expect((await pool.compress(png)).format).toBe('png');
    } finally {
      pool.terminate();
    }
  });

  it('returns exactly the input bytes when a view into a larger buffer cannot shrink', async () => {
    const best = (await compress(await toPng(photoLike(64, 64)), { lossless: true })).data;
    const backing = new Uint8Array(best.byteLength + 5000);
    backing.set(best, 1000);
    const view = backing.subarray(1000, 1000 + best.byteLength);
    const pool = createWorkerPool({ size: 1 });
    try {
      const result = await pool.compress(view, { lossless: true });
      expect(result.optimized).toBe(false);
      expect(result.data).toEqual(best);
      expect(result.data.buffer.byteLength).toBe(best.byteLength);
      expect(backing.byteLength).toBe(best.byteLength + 5000);
    } finally {
      pool.terminate();
    }
  });

  it('enforces the time limit by killing the worker', async () => {
    const png = await toPng(photoLike(600, 600));
    const pool = createWorkerPool({ size: 1, timeoutMs: 1 });
    try {
      const error: unknown = await pool.compress(png).catch((e: unknown) => e);
      expect((error as TinyWebpError).code).toBe('TIMEOUT');
    } finally {
      pool.terminate();
    }
  });
});
