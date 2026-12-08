import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    node: 'src/node/index.ts',
    browser: 'src/browser/index.ts',
    'worker.node': 'src/node/worker.ts',
    'worker.browser': 'src/browser/worker.ts',
    'worker-script.node': 'src/node/worker-script.ts',
    'worker-script.browser': 'src/browser/worker-script.ts',
  },
  format: 'esm',
  target: 'es2022',
  dts: { entry: { node: 'src/node/index.ts', 'worker.node': 'src/node/worker.ts' } },
  sourcemap: true,
  clean: true,
  splitting: true,
});
