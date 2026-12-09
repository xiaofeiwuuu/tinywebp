import { getEventListeners } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TinyWebpError } from '../src/core/errors.js';
import { createWorkerPool, type WorkerHandle } from '../src/core/pool.js';
import type { WorkerRequest, WorkerResponse } from '../src/core/protocol.js';
import type { CompressResult } from '../src/core/types.js';

/** A PNG signature and IHDR are all `toBytes` + the fake worker need. */
const INPUT = new Uint8Array([1, 2, 3]);

class FakeWorker implements WorkerHandle {
  requests: WorkerRequest[] = [];
  terminated = false;
  private listener: ((response: WorkerResponse) => void) | undefined;
  private errorListener: ((error: unknown) => void) | undefined;

  transfers: ArrayBuffer[][] = [];
  /** When set, the next `post` throws like a failed structured clone. */
  failNextPost = false;

  post(request: WorkerRequest, transfer: ArrayBuffer[]): void {
    if (this.failNextPost) {
      this.failNextPost = false;
      throw new Error('DataCloneError');
    }
    this.requests.push(request);
    this.transfers.push(transfer);
  }
  onMessage(listener: (response: WorkerResponse) => void): void {
    this.listener = listener;
  }
  onError(listener: (error: unknown) => void): void {
    this.errorListener = listener;
  }
  terminate(): void {
    this.terminated = true;
  }
  /** Completes the most recent request. */
  finish(): void {
    const request = this.requests.at(-1)!;
    const result = { size: request.id } as CompressResult;
    this.listener?.({ id: request.id, ok: true, result });
  }
  fail(code: 'INVALID_IMAGE', message: string): void {
    this.listener?.({ id: this.requests.at(-1)!.id, ok: false, error: { code, message } });
  }
  crash(): void {
    this.errorListener?.(new Error('boom'));
  }
}

function setup(options?: Parameters<typeof createWorkerPool>[2]) {
  const workers: FakeWorker[] = [];
  const pool = createWorkerPool(
    () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    2,
    options,
  );
  return { pool, workers };
}

/** Lets the pool's internal `await toBytes()` and promise callbacks run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof TinyWebpError ? error.code : 'unexpected'),
  );

afterEach(() => {
  vi.useRealTimers();
});

describe('worker pool', () => {
  it('starts workers on demand up to its size and queues the rest', async () => {
    const { pool, workers } = setup();
    const results = [pool.compress(INPUT), pool.compress(INPUT), pool.compress(INPUT)];
    await flush();
    expect(workers).toHaveLength(2);
    expect(workers[0].requests).toHaveLength(1);
    expect(workers[1].requests).toHaveLength(1);

    workers[0].finish();
    await flush();
    expect(workers[0].requests).toHaveLength(2);
    workers[0].finish();
    workers[1].finish();
    expect((await Promise.all(results)).map((result) => result.size)).toEqual([1, 2, 3]);
    expect(workers).toHaveLength(2);
  });

  it('does not send the AbortSignal to the worker', async () => {
    const { pool, workers } = setup();
    void pool.compress(INPUT, { quality: 80, signal: new AbortController().signal });
    await flush();
    expect(workers[0].requests[0].options).toEqual({ quality: 80 });
  });

  it('rebuilds errors reported by the worker', async () => {
    const { pool, workers } = setup();
    const result = pool.compress(INPUT);
    await flush();
    workers[0].fail('INVALID_IMAGE', 'bad pixels');
    await expect(result).rejects.toThrow('bad pixels');
    expect(await codeOf(result)).toBe('INVALID_IMAGE');
  });

  it('terminates and replaces a worker that exceeds the time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pool, workers } = setup({ size: 1, timeoutMs: 1000 });
    const slow = pool.compress(INPUT);
    const next = pool.compress(INPUT);
    await flush();
    vi.advanceTimersByTime(1000);
    expect(await codeOf(slow)).toBe('TIMEOUT');
    expect(workers[0].terminated).toBe(true);

    expect(workers).toHaveLength(2);
    workers[1].finish();
    expect((await next).size).toBe(2);
  });

  it('terminates the worker when a running task is aborted', async () => {
    const { pool, workers } = setup({ size: 1 });
    const controller = new AbortController();
    const result = pool.compress(INPUT, { signal: controller.signal });
    await flush();
    controller.abort();
    expect(await codeOf(result)).toBe('ABORTED');
    expect(workers[0].terminated).toBe(true);
  });

  it('drops a queued task on abort without touching the busy worker', async () => {
    const { pool, workers } = setup({ size: 1 });
    const controller = new AbortController();
    const running = pool.compress(INPUT);
    const queued = pool.compress(INPUT, { signal: controller.signal });
    await flush();
    controller.abort();
    expect(await codeOf(queued)).toBe('ABORTED');
    expect(workers[0].terminated).toBe(false);
    workers[0].finish();
    expect((await running).size).toBe(1);
    expect(workers[0].requests).toHaveLength(1);
  });

  it('fails the running task when its worker crashes', async () => {
    const { pool, workers } = setup({ size: 1 });
    const result = pool.compress(INPUT);
    await flush();
    workers[0].crash();
    expect(await codeOf(result)).toBe('WORKER_ERROR');
    expect(workers[0].terminated).toBe(true);
  });

  it('fails only the task whose request cannot be sent and keeps the worker', async () => {
    const { pool, workers } = setup({ size: 1 });
    const first = pool.compress(INPUT);
    await flush();
    workers[0].failNextPost = true;
    const unsendable = pool.compress(INPUT);
    const next = pool.compress(INPUT);
    await flush();
    workers[0].finish();
    expect((await first).size).toBe(1);
    expect(await codeOf(unsendable)).toBe('INVALID_OPTIONS');
    await flush();
    workers[0].finish();
    expect((await next).size).toBe(3);
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(false);
  });

  it('honours an abort that happens right after the call', async () => {
    const { pool, workers } = setup();
    const controller = new AbortController();
    const result = pool.compress(new Blob([INPUT]), { signal: controller.signal });
    controller.abort();
    expect(await codeOf(result)).toBe('ABORTED');
    expect(workers).toHaveLength(0);
  });

  it('honours a terminate that happens right after the call', async () => {
    const { pool, workers } = setup();
    const result = pool.compress(new Blob([INPUT]));
    pool.terminate();
    expect(await codeOf(result)).toBe('ABORTED');
    expect(workers).toHaveLength(0);
  });

  it('leaves no abort listeners behind', async () => {
    const { pool, workers } = setup({ size: 1 });
    const { signal } = new AbortController();
    const results = [1, 2, 3].map(() => pool.compress(INPUT, { signal }));
    for (let i = 0; i < results.length; i++) {
      await flush();
      workers[0].finish();
    }
    await Promise.all(results);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('snapshots the input when called, sending exactly the viewed bytes', async () => {
    const { pool, workers } = setup({ size: 1 });
    const backing = new Uint8Array(1000).fill(7);
    const view = backing.subarray(100, 110);
    void pool.compress(INPUT);
    void pool.compress(view);
    await flush();
    backing.fill(0); // the caller reuses its buffer while the task is queued
    workers[0].finish();
    await flush();
    const sent = workers[0].requests[1].bytes;
    expect([...sent]).toEqual(Array<number>(10).fill(7));
    expect(sent.buffer.byteLength).toBe(10);
    expect(workers[0].transfers[1]).toEqual([sent.buffer]);
  });

  it("copies a Node Buffer instead of transferring the caller's memory", async () => {
    // Buffer.prototype.slice returns a view, unlike Uint8Array.prototype.slice.
    const { pool, workers } = setup({ size: 1 });
    const large = Buffer.alloc(64 * 1024, 7); // owns its ArrayBuffer
    const small = Buffer.from([1, 2, 3]); // lives in Node's shared Buffer pool
    void pool.compress(large);
    void pool.compress(small);
    await flush();
    workers[0].finish();
    await flush();
    const [first, second] = workers[0].requests;
    expect(first.bytes.buffer).not.toBe(large.buffer);
    expect(second.bytes.buffer).not.toBe(small.buffer);
    expect(second.bytes.buffer.byteLength).toBe(3);
    expect([...second.bytes]).toEqual([1, 2, 3]);
  });

  it('copies the input before returning, not after its first await', async () => {
    const { pool, workers } = setup({ size: 1 });
    const input = new Uint8Array([9, 8, 7]);
    void pool.compress(input);
    input.fill(0); // same tick: the caller reuses its buffer straight away
    await flush();
    expect([...workers[0].requests[0].bytes]).toEqual([9, 8, 7]);
  });

  it('treats an unbounded time limit as none and clamps a huge one', async () => {
    for (const timeoutMs of [Infinity, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const { pool, workers } = setup({ size: 1, timeoutMs });
      const result = codeOf(pool.compress(INPUT));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // A delay above 2^31 - 1 ms would otherwise fire after 1 ms.
      expect(workers[0].terminated).toBe(false);
      workers[0].finish();
      expect(await result).toBe('resolved');
      pool.terminate();
    }
  });

  it.each([0, -5, NaN, '100' as unknown as number])('rejects timeoutMs %s', (timeoutMs) => {
    expect(() => setup({ timeoutMs })).toThrow(TinyWebpError);
  });

  it('captures the options at the call, like the input', async () => {
    const { pool, workers } = setup({ size: 1 });
    const background: [number, number, number] = [255, 255, 255];
    void pool.compress(INPUT);
    void pool.compress(INPUT, { format: 'jpeg', background });
    background.fill(0); // reused while the task waits in the queue
    await flush();
    workers[0].finish();
    await flush();
    expect(workers[0].requests[1].options).toEqual({ format: 'jpeg', background: [255, 255, 255] });
  });

  it('rejects options that cannot be copied without disturbing the pool', async () => {
    const { pool, workers } = setup({ size: 1 });
    const bad = { quality: (() => 80) as unknown as number };
    expect(await codeOf(pool.compress(INPUT, bad))).toBe('INVALID_OPTIONS');
    const next = codeOf(pool.compress(INPUT));
    await flush();
    workers[0].finish();
    expect(await next).toBe('resolved');
  });

  it('refuses work beyond maxQueue without copying it, and recovers', async () => {
    const { pool, workers } = setup({ size: 1, maxQueue: 1 });
    const running = codeOf(pool.compress(INPUT));
    const waiting = codeOf(pool.compress(INPUT));
    const view = vi.spyOn(ArrayBuffer, 'isView');
    expect(await codeOf(pool.compress(INPUT))).toBe('QUEUE_FULL');
    expect(view).not.toHaveBeenCalled(); // rejected before the input was looked at
    view.mockRestore();
    await flush();
    workers[0].finish();
    expect(await running).toBe('resolved');
    // One finished, so one place in the queue is free again.
    const next = codeOf(pool.compress(INPUT));
    await flush();
    workers[0].finish();
    await flush();
    workers[0].finish();
    expect(await waiting).toBe('resolved');
    expect(await next).toBe('resolved');
  });

  it('never queues with maxQueue 0, but still fills every worker', async () => {
    const { pool, workers } = setup({ size: 2, maxQueue: 0 });
    const first = codeOf(pool.compress(INPUT));
    const second = codeOf(pool.compress(INPUT));
    expect(await codeOf(pool.compress(INPUT))).toBe('QUEUE_FULL');
    await flush();
    expect(workers).toHaveLength(2);
    workers[0].finish();
    workers[1].finish();
    expect([await first, await second]).toEqual(['resolved', 'resolved']);
  });

  it('counts a Blob that finished reading after the queue filled up', async () => {
    const { pool } = setup({ size: 1, maxQueue: 1 });
    void pool.compress(INPUT).catch(() => undefined);
    const blob = codeOf(pool.compress(new Blob([INPUT]))); // admitted, still reading
    void pool.compress(INPUT).catch(() => undefined); // takes the one waiting place
    expect(await blob).toBe('QUEUE_FULL');
    pool.terminate();
  });

  it.each([-1, 1.5, NaN, '3' as unknown as number])('rejects maxQueue %s', (maxQueue) => {
    expect(() => setup({ maxQueue })).toThrow(TinyWebpError);
  });

  it('reports a worker that cannot be started and keeps serving', async () => {
    let attempts = 0;
    const worker = new FakeWorker();
    const pool = createWorkerPool(() => {
      if (attempts++ === 0) throw new Error('bad worker URL');
      return worker;
    }, 1);
    expect(await codeOf(pool.compress(INPUT))).toBe('WORKER_ERROR');
    const next = pool.compress(INPUT);
    await flush();
    worker.finish();
    expect((await next).size).toBe(2);
  });

  it('falls back to the default size when given a non-number', async () => {
    const { pool, workers } = setup({ size: Number.NaN });
    void pool.compress(INPUT);
    void pool.compress(INPUT);
    void pool.compress(INPUT);
    await flush();
    expect(workers).toHaveLength(2);
  });

  it('ignores late events from a worker it already discarded', async () => {
    const { pool, workers } = setup({ size: 1 });
    const controller = new AbortController();
    const result = pool.compress(INPUT, { signal: controller.signal });
    await flush();
    controller.abort();
    expect(await codeOf(result)).toBe('ABORTED');
    // `worker_threads` emits `exit` after terminate(); it must not fail the next task.
    const next = pool.compress(INPUT);
    await flush();
    workers[0].crash();
    workers[1].finish();
    expect((await next).size).toBe(2);
  });

  it('rejects everything on terminate and refuses new work', async () => {
    const { pool, workers } = setup({ size: 1 });
    const running = pool.compress(INPUT);
    const queued = pool.compress(INPUT);
    await flush();
    pool.terminate();
    expect(await codeOf(running)).toBe('ABORTED');
    expect(await codeOf(queued)).toBe('ABORTED');
    expect(workers[0].terminated).toBe(true);
    expect(await codeOf(pool.compress(INPUT))).toBe('ABORTED');
  });
});
