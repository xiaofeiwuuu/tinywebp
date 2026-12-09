/**
 * Runs in a real browser, against the built package exactly as a bundler
 * resolves it. Writes a JSON report into #result for `run.ts` to read.
 */
import {
  compress,
  probe,
  TinyWebpError,
  type CompressOptions,
  type CompressResult,
} from 'tinywebp';
import { createWorkerPool } from 'tinywebp/worker';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const checks: Check[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  checks.push({ name, ok, detail });
};

/** A photo-like test image, encoded by the browser itself. */
async function draw(type: string, width = 320, height = 240): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  const gradient = context.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, '#2a6fdb');
  gradient.addColorStop(0.5, '#f2c14e');
  gradient.addColorStop(1, '#d7263d');
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#ffffff';
  context.font = 'bold 40px sans-serif';
  context.fillText('tinywebp', 30, 130);
  const blob = await canvas.convertToBlob({ type, quality: 0.98 });
  return new Uint8Array(await blob.arrayBuffer());
}

/** What a browser makes of the bytes: proof that the output is a real image. */
async function decodedSize(result: CompressResult): Promise<string> {
  const bitmap = await createImageBitmap(
    new Blob([result.data as BlobPart], { type: result.mimeType }),
  );
  return `${bitmap.width}x${bitmap.height}`;
}

const describe = (result: CompressResult): string =>
  `${result.format} ${result.width}x${result.height} ${result.size}B q=${String(result.quality)}`;

async function run(): Promise<void> {
  const png = await draw('image/png');
  const jpeg = await draw('image/jpeg');

  const cases: [string, Uint8Array, CompressOptions, string][] = [
    ['png to png', png, {}, '320x240'],
    ['png to webp', png, { format: 'webp' }, '320x240'],
    ['png to jpeg, resized', png, { format: 'jpeg', maxWidth: 160 }, '160x120'],
    ['png to lossless webp', png, { format: 'webp', lossless: true }, '320x240'],
    ['jpeg to jpeg', jpeg, {}, '320x240'],
    ['jpeg to webp, fast', jpeg, { format: 'webp', effort: 'fast' }, '320x240'],
    ['jpeg to png', jpeg, { format: 'png', maxHeight: 60 }, '80x60'],
  ];

  const pool = createWorkerPool({ size: 2 });
  let webp: Uint8Array | undefined;
  for (const [name, input, options, size] of cases) {
    const inline = await compress(input, options);
    const pooled = await pool.compress(input, options);
    const shown = await decodedSize(inline);
    check(
      name,
      shown === size && Array.isArray(inline.warnings),
      `${describe(inline)}, browser sees ${shown}`,
    );
    const same =
      pooled.size === inline.size &&
      pooled.quality === inline.quality &&
      pooled.searchScore === inline.searchScore &&
      pooled.data.every((byte, i) => byte === inline.data[i]);
    check(`${name}: worker matches`, same, describe(pooled));
    if (name === 'png to webp') webp = inline.data;
  }

  const fromWebp = await compress(webp!, { format: 'jpeg' });
  check('webp to jpeg', (await decodedSize(fromWebp)) === '320x240', describe(fromWebp));

  const info = await probe(new Blob([png as BlobPart]));
  check(
    'probe a Blob',
    info.format === 'png' && info.width === 320 && !info.animated,
    JSON.stringify(info),
  );

  // The caller may reuse its buffer the moment the pool has been called.
  const scratch = png.slice();
  const pending = pool.compress(scratch, { format: 'webp' });
  scratch.fill(0);
  check('pool snapshots its input', (await pending).format === 'webp');

  const controller = new AbortController();
  const aborted = pool.compress(png, { signal: controller.signal });
  controller.abort();
  const abortCode = await aborted.then(
    () => 'resolved',
    (error: unknown) => (error instanceof TinyWebpError ? error.code : String(error)),
  );
  check('abort reaches a worker', abortCode === 'ABORTED', abortCode);

  const garbage = await pool.compress(new Uint8Array(64)).then(
    () => 'resolved',
    (error: unknown) => (error instanceof TinyWebpError ? error.code : String(error)),
  );
  check('typed errors cross the worker boundary', garbage === 'UNSUPPORTED_FORMAT', garbage);
  check('pool still works afterwards', (await pool.compress(png)).format === 'png');
  pool.terminate();
}

const output = document.querySelector('#result')!;
run().then(
  () => {
    output.textContent = JSON.stringify({ checks });
  },
  (error: unknown) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    output.textContent = JSON.stringify({ checks, crashed: detail });
  },
);
