// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { diskReaders, parseChanges, plan, type Plan } from '../../scripts/select-tests';

const READER = resolve(import.meta.dirname, '../..');
const mod = (path: string) => ({ status: 'M', path });

/** Runs the real selection in its own process: Vitest cannot start a second instance of itself inside a test. */
function select(p: Plan): { files: string[]; total: number; full?: string } {
  const code = `const m = await import('./scripts/select-tests.ts'); console.log('\\n@' + JSON.stringify(await m.select(${JSON.stringify(p)})))`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: READER, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out.slice(out.lastIndexOf('\n@') + 2));
}

describe('unit test selection for a pull request', () => {
  it('reads the paths and states git prints', () => {
    expect(parseChanges('M\0reader/src/a b.ts\0D\0reader/src/c.ts\0')).toEqual([mod('reader/src/a b.ts'), { status: 'D', path: 'reader/src/c.ts' }]);
    expect(parseChanges('')).toEqual([]);
  });

  it('follows sources, contract files and the headers file, and ignores what no unit test reads', () => {
    const related = ['reader/src/offline/lease.ts', 'reader/src/styles/app.css', 'reader/src/sw/sw.js', 'reader/bench/x.ts',
      'contracts/reader-api/v1/fixtures/push-key.json', 'contracts/reader-api/v1/openapi.yaml', 'deploy/reader-headers.caddy'];
    const none = ['reader/README.md', 'docs/CI.md', 'reader/e2e/a.spec.ts', 'reader/scripts/mutation.mjs', 'reader/playwright.config.ts', 'core/src/x.py',
      'contracts/reader-push-check.test.mjs', 'contracts/scripts/lib/select-changed.mjs'];
    expect(plan([...related, ...none].map(mod))).toEqual({ related });
  });

  it.each(['reader/package.json', 'reader/package-lock.json', 'reader/vite.config.ts', 'reader/vitest.config.ts', 'reader/tsconfig.json',
    'reader/src/test/setup.ts', 'reader/src/test/timing.ts', 'reader/src/types.d.ts', 'reader/scripts/select-tests.ts', 'reader/scripts/gen-api.mjs',
    'reader/public/x.svg', 'reader/index.html', 'contracts/package.json', 'deploy/Caddyfile', 'Makefile', '.github/workflows/ci.yml',
  ])('runs everything when %s changed', (path) => {
    expect(plan([mod('reader/src/offline/lease.ts'), mod(path)])).toEqual({ full: `${path} changed` });
  });

  it('runs everything for a deleted source and for a change the unit tests cannot see', () => {
    expect(plan([mod('reader/src/a.ts'), { status: 'D', path: 'reader/src/b.ts' }])).toEqual({ full: 'reader/src/b.ts was deleted' });
    expect(plan([mod('reader/e2e/a.spec.ts')])).toHaveProperty('full');
    expect(plan([])).toHaveProperty('full');
  });

  it('knows every file that reads from disk: a test, a test helper, or the one the Vite configuration imports', () => {
    expect(diskReaders().filter((f) => !/\.test(-util)?\.tsx?$/.test(f))).toEqual(['src/sw/buildSw.ts']);
    expect(diskReaders()).toContain('src/offline/noWebStorage.test.ts');
  });

  it('has no unit test that uses a script of the contracts, which the selection ignores', () => {
    const files = ['src', 'bench'].flatMap((d) => readdirSync(resolve(READER, d), { recursive: true, encoding: 'utf8' }).map((f) => resolve(READER, d, f)));
    const users = files.filter((f) => /\.tsx?$/.test(f) && f !== import.meta.filename && /contracts\/[^'"`]*\.mjs/.test(readFileSync(f, 'utf8')));
    expect(users).toEqual([]);
  });

  it('selects the importers of a change plus the tests that read from disk', () => {
    const { files, total, full } = select({ related: ['reader/src/ble/adapter.ts'] });
    expect(full).toBeUndefined();
    expect(files).toEqual(expect.arrayContaining(['src/ble/adapter.test.ts', 'src/offline/noWebStorage.test.ts', 'src/discovery/catalogue.test.ts']));
    expect(files).not.toContain('src/api/client.test.ts');
    expect(files.length).toBeLessThan(total);
  }, 60_000);

  it('runs everything when nothing imports the change', () => {
    expect(select({ related: ['reader/src/main.tsx'] })).toMatchObject({ files: [], full: 'no test file imports the changed files' });
  }, 60_000);
});
