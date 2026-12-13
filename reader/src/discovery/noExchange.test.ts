// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(f) && !/\.test\.|test-util|\.gen\./.test(f) ? [p] : [];
  });
}

describe('the web Reader never calls the grant or exchange routes (rule web-navigate)', () => {
  it('no source of the Reader but the service worker\'s hands-off list names them', () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(50);
    for (const f of files) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(code, f).not.toMatch(/api\/endpoints\/v1|\/grants|\/exchange/);
    }
  });

  it('discovery makes requests to the identity and catalogue routes only', () => {
    const code = readFileSync(join(SRC, 'discovery/identity.ts'), 'utf8');
    const routes = [...code.matchAll(/'(\/\.well-known[^']*)'/g)].map((m) => m[1]);
    expect(routes).toEqual(['/.well-known/mecon/endpoints/v1/catalogue', '/.well-known/mecon/endpoints/v1/identity']);
  });
});
