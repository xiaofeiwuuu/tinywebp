import { TinyWebpError } from './errors.js';
import { toBytes, viewBytes } from './input.js';
import type { TransferableOptions, WorkerRequest, WorkerResponse } from './protocol.js';
import type { CompressInput, CompressOptions, CompressResult } from './types.js';

/** Minimal surface the pool needs from a Web Worker or a `worker_threads` Worker. */
export interface WorkerHandle {
  /** Posts a request, transferring ownership of the listed buffers. */
  post(request: WorkerRequest, transfer: ArrayBuffer[]): void;
  onMessage(listener: (response: WorkerResponse) => void): void;
  onError(listener: (error: unknown) => void): void;
  terminate(): void;
  /** Lets an idle worker stop keeping the host process alive (Node only). */
  setActive?(active: boolean): void;
}

export interface WorkerPoolOptions {
  /** Maximum number of workers. Workers are started on demand. */
  size?: number;
  /**
   * Per-image time limit in milliseconds, counted from when a worker picks
   * the image up. On expiry the worker is terminated and replaced.
   */
  timeoutMs?: number;
  /**
   * Most images allowed to wait for a free worker. Each waiting image holds a
   * copy of its input, so an unbounded queue is unbounded memory. Once the
   * queue is full, `compress` rejects with `QUEUE_FULL` before copying
   * anything; `0` means never wait. Default: no limit.
   */
  maxQueue?: number;
}

export interface WorkerPool {
  /**
   * Same contract as the top-level `compress`, but runs off the calling
   * thread. Aborting `options.signal` terminates the worker mid-encode.
   */
  compress(input: CompressInput, options?: CompressOptions): Promise<CompressResult>;
  /** Stops every worker and rejects all unfinished work. */
  terminate(): void;
}

interface Task {
  request: WorkerRequest;
  signal: AbortSignal | undefined;
  /** The worker running this task, or `undefined` while it waits in the queue. */
  slot: Slot | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  onAbort: () => void;
  resolve(result: CompressResult): void;
  reject(error: unknown): void;
}

interface Slot {
  handle: WorkerHandle;
  task: Task | undefined;
  /** Set once the worker has been discarded; late events from it are ignored. */
  dead: boolean;
}

const aborted = (signal: AbortSignal | undefined): TinyWebpError =>
  new TinyWebpError('ABORTED', 'Compression was aborted', { cause: signal?.reason });

/** Longest delay a timer accepts; anything above it fires almost at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `undefined` means no time limit. */
function resolveTimeout(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || timeoutMs === Infinity) return undefined;
  if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
    throw new TinyWebpError(
      'INVALID_OPTIONS',
      `\`timeoutMs\` must be a positive number, got ${String(timeoutMs)}`,
    );
  }
  return Math.min(timeoutMs, MAX_TIMER_MS);
}

/** `Infinity` means no limit. */
function resolveMaxQueue(maxQueue: number | undefined): number {
  if (maxQueue === undefined || maxQueue === Infinity) return Infinity;
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    throw new TinyWebpError(
      'INVALID_OPTIONS',
      `\`maxQueue\` must be a non-negative integer, got ${String(maxQueue)}`,
    );
  }
  return maxQueue;
}

export function createWorkerPool(
  spawn: () => WorkerHandle,
  defaultSize: number,
  options: WorkerPoolOptions = {},
): WorkerPool {
  const requested = options.size ?? defaultSize;
  const size = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : defaultSize;
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const maxQueue = resolveMaxQueue(options.maxQueue);
  const slots: Slot[] = [];
  const queue: Task[] = [];
  let nextId = 1;
  let terminated = false;

  /** Detaches everything that could still fire for a task that is being settled. */
  const release = (task: Task): void => {
    task.signal?.removeEventListener('abort', task.onAbort);
    clearTimeout(task.timer);
    task.timer = undefined;
    task.slot = undefined;
  };

  const discard = (slot: Slot): void => {
    slot.dead = true;
    const index = slots.indexOf(slot);
    if (index >= 0) slots.splice(index, 1);
    slot.handle.terminate();
  };

  /** Fails the slot's current task and discards the worker, whose state is unknown. */
  const failSlot = (slot: Slot, error: unknown): void => {
    if (slot.dead) return;
    const { task } = slot;
    slot.task = undefined;
    discard(slot);
    if (task) {
      release(task);
      task.reject(error);
    }
    dispatch();
  };

  const addSlot = (): Slot => {
    const slot: Slot = { handle: spawn(), task: undefined, dead: false };
    slot.handle.onMessage((response) => {
      const { task } = slot;
      if (slot.dead || !task || task.request.id !== response.id) return;
      slot.task = undefined;
      slot.handle.setActive?.(false);
      release(task);
      if (response.ok) task.resolve(response.result);
      else task.reject(new TinyWebpError(response.error.code, response.error.message));
      dispatch();
    });
    slot.handle.onError((cause) => {
      failSlot(slot, new TinyWebpError('WORKER_ERROR', 'Compression worker crashed', { cause }));
    });
    slots.push(slot);
    return slot;
  };

  const run = (slot: Slot, task: Task): void => {
    slot.task = task;
    task.slot = slot;
    slot.handle.setActive?.(true);
    if (timeoutMs !== undefined) {
      task.timer = setTimeout(() => {
        failSlot(
          slot,
          new TinyWebpError('TIMEOUT', `Compression exceeded the ${timeoutMs} ms time limit`),
        );
      }, timeoutMs);
    }
    try {
      // The pool owns this copy of the input, so hand it over without cloning.
      slot.handle.post(task.request, [task.request.bytes.buffer as ArrayBuffer]);
    } catch (cause) {
      // Nothing was sent (e.g. an option that cannot be cloned): the worker is
      // still healthy, so only this task fails.
      slot.task = undefined;
      slot.handle.setActive?.(false);
      release(task);
      task.reject(
        new TinyWebpError('INVALID_OPTIONS', 'Options could not be sent to the worker', { cause }),
      );
    }
  };

  function dispatch(): void {
    while (queue.length > 0) {
      let slot = slots.find((candidate) => !candidate.task);
      if (!slot && slots.length < size) {
        try {
          slot = addSlot();
        } catch (cause) {
          const task = queue.shift()!;
          release(task);
          task.reject(
            new TinyWebpError('WORKER_ERROR', 'Compression worker failed to start', { cause }),
          );
          continue;
        }
      }
      if (!slot) return;
      run(slot, queue.shift()!);
    }
  }

  /** Refuses a task that would have to wait in an already full queue. */
  const requireRoom = (): void => {
    const canStartNow = slots.length < size || slots.some((slot) => !slot.task);
    if (!canStartNow && queue.length >= maxQueue) {
      throw new TinyWebpError(
        'QUEUE_FULL',
        `All ${size} workers are busy and ${queue.length} images are already waiting`,
      );
    }
  };

  return {
    async compress(input, options = {}) {
      if (terminated) throw new TinyWebpError('ABORTED', 'The worker pool has been terminated');
      // Before anything is copied: a full queue must not cost memory.
      requireRoom();
      const { signal, ...rest } = options;
      // Options are captured now, like the input bytes: a queued task must
      // not see an array (such as `background`) the caller changes later.
      let transferable: TransferableOptions;
      try {
        transferable = structuredClone(rest);
      } catch (cause) {
        throw new TinyWebpError('INVALID_OPTIONS', 'Options cannot be sent to a worker', { cause });
      }
      // Copy an in-memory input before the first `await`, while the caller
      // is still blocked: from here on they may reuse their buffer, and the
      // copy is what gets transferred to the worker. (`new Uint8Array(view)`,
      // not `.slice()`: on a Node Buffer that returns a view of the same
      // memory, and transferring it would empty the caller's Buffer.)
      // A Blob is immutable, so reading it later is safe.
      const view = viewBytes(input);
      const bytes = view ? new Uint8Array(view) : await toBytes(input);
      // Reading a Blob took a while; the queue may have filled up meanwhile.
      if (!view && !terminated) requireRoom();
      // Checked after the await so an abort or terminate during it is not lost.
      if (terminated) throw new TinyWebpError('ABORTED', 'The worker pool has been terminated');
      if (signal?.aborted) throw aborted(signal);

      return new Promise<CompressResult>((resolve, reject) => {
        const task: Task = {
          request: { id: nextId++, bytes, options: transferable },
          signal,
          slot: undefined,
          timer: undefined,
          resolve,
          reject,
          onAbort: () => {
            if (task.slot) {
              // Only terminating the worker can interrupt a running encode.
              failSlot(task.slot, aborted(signal));
              return;
            }
            const index = queue.indexOf(task);
            if (index < 0) return;
            queue.splice(index, 1);
            release(task);
            reject(aborted(signal));
          },
        };
        signal?.addEventListener('abort', task.onAbort, { once: true });
        queue.push(task);
        dispatch();
      });
    },

    terminate() {
      terminated = true;
      const stopped = new TinyWebpError('ABORTED', 'The worker pool has been terminated');
      for (const task of queue.splice(0)) {
        release(task);
        task.reject(stopped);
      }
      for (const slot of [...slots]) {
        const { task } = slot;
        slot.task = undefined;
        discard(slot);
        if (task) {
          release(task);
          task.reject(stopped);
        }
      }
    },
  };
}
