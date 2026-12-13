/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { writeSw } from './src/sw/buildSw.ts';
import { buildCsp, ENDPOINT_ORIGINS_ENV, parseEndpointOrigins } from './src/discovery/csp.ts';

const commit = process.env.RENDER_GIT_COMMIT?.trim();
// MECON_SW=off builds without the service worker (no /sw.js). Test-only: it
// reproduces a pre-worker release (v0.1.0, v0.2.0) for the rollback e2e.
const swEnabled = process.env.MECON_SW !== 'off';

// Publishes the served build's commit at /version.json (the Reader compares it
// with the commit compiled into the bundle to detect a stale installed shell).
// The Backend's /health reports the Backend's commit, so it cannot be used for this.
function versionJson(): Plugin {
  const body = JSON.stringify({ commit: commit ? commit : null });
  return {
    name: 'mecon-version-json',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: body });
    },
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(body);
      });
    },
  };
}

// Writes the versioned service worker to <outDir>/sw.js after the bundle and the
// public files are in place, listing every built file for the precache.
function serviceWorker(): Plugin {
  let outDir = 'dist';
  return {
    name: 'mecon-service-worker',
    apply: 'build',
    configResolved(cfg) {
      outDir = resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      writeSw(outDir, resolve(import.meta.dirname, 'src/sw/sw.js'), commit ? commit : null);
    },
  };
}

// The same policy as deploy/reader-headers.caddy, from the same builder (src/discovery/csp.ts); a test compares
// them. Applied to `vite preview` so the e2e run exercises the built app under the production CSP. With
// MECON_ENDPOINT_ORIGINS unset it is exactly the strict single-origin policy.
const CSP = buildCsp(parseEndpointOrigins(process.env[ENDPOINT_ORIGINS_ENV]));

export default defineConfig({
  plugins: [react(), versionJson(), ...(swEnabled ? [serviceWorker()] : [])],
  define: {
    __BUILD_COMMIT__: JSON.stringify(commit ? commit : null),
  },
  preview: { headers: { 'Content-Security-Policy': CSP } },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Shared CI runners can be several jobs to a host; the 5 s default timed out a passing multi-step test there.
    testTimeout: 30_000,
    include: ['src/**/*.test.{ts,tsx}', 'bench/**/*.test.ts'],
  },
});
