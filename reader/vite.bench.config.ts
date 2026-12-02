import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The Bluetooth connect bench build: one self-contained script and its page, in dist-bench/.
// Separate from vite.config.ts on purpose: no service worker, no version file, no public files,
// and the Reader's own build never sees bench/.
//
//   npm run bench:build   ->   dist-bench/ble-connect-bench.js  and  dist-bench/ble-connect.html
function page(): Plugin {
  return {
    name: 'bench-page',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'ble-connect.html', source: readFileSync(resolve(import.meta.dirname, 'bench/ble-connect.html'), 'utf8') });
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [page()],
  build: {
    outDir: 'dist-bench',
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    lib: { entry: resolve(import.meta.dirname, 'bench/ble-connect-entry.ts'), formats: ['iife'], name: 'MeconBleConnectBench', fileName: () => 'ble-connect-bench.js' },
  },
});
