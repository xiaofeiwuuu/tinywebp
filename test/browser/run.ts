/**
 * Browser smoke test: bundles `main.ts` with Vite the way an application
 * would, serves the result, opens it in headless Chrome and reports the
 * checks the page ran. Exits non-zero when any of them failed.
 *
 *   node --experimental-strip-types test/browser/run.ts
 *
 * Chrome is found through `CHROME_PATH`, or in its usual places.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build, preview } from 'vite';

const TIME_LIMIT_MS = 120_000;
const DEBUG_PORT = 9777;
const root = dirname(fileURLToPath(import.meta.url));

interface Report {
  checks: { name: string; ok: boolean; detail: string }[];
  crashed?: string;
}

interface Target {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

const say = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = candidates.find((path) => path !== undefined && existsSync(path));
  if (!found) throw new Error('Chrome not found; set CHROME_PATH');
  return found;
}

/** Opens `url` in headless Chrome and returns the text of #result once it changes. */
async function readResult(url: string, profile: string, deadline: number): Promise<string> {
  const chrome = spawn(
    findChrome(),
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      url,
    ],
    { stdio: 'ignore' },
  );
  try {
    let target: Target | undefined;
    while (!target) {
      if (Date.now() > deadline) throw new Error('Chrome did not open the page in time');
      await sleep(250);
      const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`).then(
        (response) => response.json() as Promise<Target[]>,
        () => [],
      );
      target = targets.find((entry) => entry.type === 'page' && entry.url.startsWith(url));
    }

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('Could not attach to the page'));
    });
    let nextId = 0;
    const waiting = new Map<number, (value: string | undefined) => void>();
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: { result?: { value?: string } };
      };
      if (message.id !== undefined) waiting.get(message.id)?.(message.result?.result?.value);
    };
    const evaluate = (expression: string): Promise<string | undefined> =>
      new Promise((resolve) => {
        const id = ++nextId;
        waiting.set(id, resolve);
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression } }));
      });

    for (;;) {
      if (Date.now() > deadline) throw new Error('The page did not finish in time');
      await sleep(250);
      const text = await evaluate("document.querySelector('#result')?.textContent ?? 'pending'");
      if (text !== undefined && text !== 'pending') return text;
    }
  } finally {
    chrome.kill('SIGKILL');
  }
}

async function main(): Promise<number> {
  const work = await mkdtemp(join(tmpdir(), 'tinywebp-browser-'));
  const deadline = Date.now() + TIME_LIMIT_MS;
  const server = await (async () => {
    await build({
      root,
      logLevel: 'warn',
      build: { outDir: join(work, 'site'), emptyOutDir: true },
    });
    return preview({
      root,
      logLevel: 'warn',
      build: { outDir: join(work, 'site') },
      preview: { port: 0, host: '127.0.0.1' },
    });
  })();
  try {
    const address = server.httpServer.address();
    if (address === null || typeof address === 'string') throw new Error('No preview address');
    const url = `http://127.0.0.1:${address.port}/`;
    const report = JSON.parse(await readResult(url, join(work, 'profile'), deadline)) as Report;

    for (const { name, ok, detail } of report.checks) {
      say(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
    }
    if (report.crashed) say(`CRASHED ${report.crashed}`);
    const failed = report.checks.filter((entry) => !entry.ok).length;
    say(`${report.checks.length - failed} of ${report.checks.length} browser checks passed`);
    return failed > 0 || report.crashed || report.checks.length === 0 ? 1 : 0;
  } finally {
    await server.close();
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    say(
      `browser smoke test failed to run: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  },
);
