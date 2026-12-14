import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

// Test timing for loaded runners, kept out of vite.config.ts on purpose: the mutation selector runs every mutant
// when vite.config.ts changes. Vitest reads this file in preference to vite.config.ts and merges the base config in,
// for `npm test` and for the mutation script's own vitest runs alike.
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // Shared CI runners can be several jobs to a host; the 5 s default timed out a passing multi-step test there.
      testTimeout: 30_000,
      setupFiles: ['./src/test/timing.ts'],
    },
  }),
);
