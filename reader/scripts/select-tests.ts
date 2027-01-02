/**
 * Which unit test files a pull request runs (Issue #393). Prints the reason and `N of M test files`, and writes
 * `READER_TESTS=<files>` to $GITHUB_ENV for `make check-reader`; an empty list there means every test file.
 *
 *   TEST_BASE=<commit> node scripts/select-tests.ts     from reader/, with the packages installed
 *
 * The selection is the test files whose import graph reaches a changed file (vitest's own `related` rule), plus every
 * test that reads files from disk, which no import graph shows. Everything runs when TEST_BASE is unset or cannot be
 * read, when a changed file is one this script does not know to be safe (configuration, packages, test setup, a
 * deletion), or when no test reaches the change. Main, the nightly and manual runs never set TEST_BASE.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const READER = resolve(import.meta.dirname, '..');
const REPO = resolve(READER, '..');

export interface Change { status: string; path: string }
export type Plan = { full: string } | { related: string[] };

/** What one changed file (path from the repository root) means for the unit tests. */
function kindOf(path: string): 'none' | 'related' | 'full' {
  if (path.endsWith('.md') || path.startsWith('docs/')) return 'none';
  // Read by no unit test: the browser tests, the mutant list, the image build and the contracts' own scripts.
  if (/^reader\/(e2e\/|acceptance\/|scripts\/mutation\.mjs$|playwright[\w.]*\.config\.ts$|Dockerfile)|^contracts\/.+\.mjs$/.test(path)) return 'none';
  if (/^reader\/src\/test\/(setup|timing)\.ts$/.test(path) || path.endsWith('.d.ts')) return 'full';
  if (/^reader\/(src|bench)\/.+\.(tsx?|css|js|json)$/.test(path)) return 'related';
  if (/^contracts\/.+\/.+\.(json|yaml)$/.test(path) || path === 'deploy/reader-headers.caddy') return 'related';
  // Anything else the Reader's workflow starts on is unknown here; files of other components are not.
  return /^(reader|contracts|deploy)\/|^Makefile$|^\.github\/workflows\/ci\.yml$/.test(path) ? 'full' : 'none';
}

export function plan(changes: Change[]): Plan {
  const related: string[] = [];
  for (const { status, path } of changes) {
    const kind = kindOf(path);
    if (kind === 'none') continue;
    if (kind === 'full') return { full: `${path} changed` };
    if (status === 'D') return { full: `${path} was deleted` };
    related.push(path);
  }
  return related.length ? { related } : { full: 'no changed file is one the unit tests import' };
}

/** `git diff --name-status --no-renames -z` output. */
export function parseChanges(out: string): Change[] {
  const f = out.split('\0');
  const changes: Change[] = [];
  for (let i = 0; i + 1 < f.length; i += 2) changes.push({ status: f[i]!, path: f[i + 1]! });
  return changes;
}

const READS_DISK = /['"]node:(fs|fs\/promises|child_process)['"]|import\.meta\.glob|\?raw['"]/;

/** Files under src/ and bench/ that read from disk, from reader/. */
export function diskReaders(): string[] {
  return ['src', 'bench'].flatMap((d) => readdirSync(join(READER, d), { recursive: true, encoding: 'utf8' }).map((f) => join(d, f)))
    .filter((f) => /\.tsx?$/.test(f) && READS_DISK.test(readFileSync(join(READER, f), 'utf8'))).sort();
}

/** The test files to run, from reader/, or the reason for running them all. */
export async function select(p: Plan): Promise<{ files: string[]; total: number; full?: string }> {
  const { createVitest } = await import('vitest/node');
  const vitest = await createVitest('test', { root: READER, watch: false, run: true });
  try {
    const reach = async (files?: string[]) => {
      vitest.config.related = files;
      return (await vitest.getRelevantTestSpecifications()).map((s) => relative(READER, s.moduleId));
    };
    const total = (await reach()).length;
    if ('full' in p) return { files: [], total, full: p.full };
    const files = await reach(p.related.map((f) => resolve(REPO, f)));
    if (!files.length) return { files, total, full: 'no test file imports the changed files' };
    // Test files and their helpers only: src/sw/buildSw.ts reads from disk too, but the Vite configuration imports it.
    const readers = diskReaders().filter((f) => /\.test(-util)?\.tsx?$/.test(f)).map((f) => resolve(READER, f));
    return { files: [...new Set([...files, ...(await reach(readers))])].sort(), total };
  } finally {
    await vitest.close();
  }
}

async function main() {
  const base = process.env.TEST_BASE;
  let p: Plan = { full: 'no base commit' };
  if (base) {
    const d = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', base, 'HEAD'], { cwd: REPO, encoding: 'utf8' });
    p = d.status === 0 ? plan(parseChanges(d.stdout)) : { full: `cannot diff against ${base}` };
  }
  const { files, total, full } = await select(p);
  console.log(full ? `unit tests: all ${total} test files (${full})` : `unit tests: ${files.length} of ${total} test files`);
  for (const f of files) console.log(`  ${f}`);
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `READER_TESTS=${files.join(' ')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
