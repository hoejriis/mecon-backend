/**
 * Selects the mutants a pull request has to run: those with an edit on a line the pull request changed.
 *
 * Used by every mutation script in contracts/scripts and by the Reader's reader/scripts/mutation.mjs. With
 * MUTATION_BASE unset (the nightly run, a manual run, a pull request labelled full-ci, a local run, and for the
 * Reader a push to main) every mutant is selected, so a full run is the default. contracts.yml sets it on a push to
 * main too, to the commit main was at before the push. With MUTATION_BASE set to a commit, a mutant is selected when:
 *   - its file is new since that commit, or
 *   - one of its edit patterns, located in the file as it is now, overlaps a changed line, or
 *   - one of its patterns is not found (the script then reports it, so it must not be skipped), or
 *   - any file the script names as `always` changed: the script itself and the tests and helpers its mutants run
 *     against. A change that only weakens a test is what mutation testing exists to catch.
 * If the diff cannot be read, every mutant is selected. Selecting too much costs time; selecting too little would
 * let a pull request skip a security test.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root, so that every path is compared in the form `git diff` prints. */
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** A path relative to the repository root, from an absolute path or one relative to `from`. */
export const repoPath = (path, from = REPO) => relative(REPO, resolve(from, path)).split('\\').join('/');

/**
 * Parses `git diff --unified=0` output into Map<path, 'all' | Array<[first, last]>> of changed lines in the new
 * file. A new file is 'all'. A pure deletion marks the two lines it sat between.
 */
export const parseDiff = (text) => {
  const changed = new Map();
  let path = null;
  let isNew = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { path = null; isNew = false; continue; }
    if (line.startsWith('new file mode')) { isNew = true; continue; }
    if (line.startsWith('+++ ')) {
      path = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\//, '');
      if (path) changed.set(path, isNew ? 'all' : changed.get(path) ?? []);
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && path && changed.get(path) !== 'all') {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      changed.get(path).push(count === 0 ? [start, start + 1] : [start, start + count - 1]);
    }
  }
  return changed;
};

/** The first and last line (1-based) of `pattern` in `content`, or null when it does not occur. */
export const linesOf = (content, pattern) => {
  const at = content.indexOf(pattern);
  if (at < 0) return null;
  const first = content.slice(0, at).split('\n').length;
  return [first, first + pattern.split('\n').length - 1];
};

const overlaps = (ranges, [a, b]) => ranges.some(([c, d]) => a <= d && c <= b);

/**
 * The pure rule. `mutants[i]` has edits in `fileOf(m)` (a repository path) with patterns `patternsOf(m)`.
 * Returns { selected, reason }.
 */
export const selectFrom = (mutants, { changed, contentOf, fileOf, patternsOf, always = [] }) => {
  const hit = always.find((p) => changed.has(p));
  if (hit) return { selected: mutants, reason: `${hit} changed, so every mutant runs` };
  const selected = mutants.filter((m) => {
    const file = fileOf(m);
    const ranges = changed.get(file);
    if (!ranges) return false;
    if (ranges === 'all') return true;
    const content = contentOf(file);
    return patternsOf(m).some((p) => {
      const span = linesOf(content, p);
      return span === null || overlaps(ranges, span);
    });
  });
  return { selected, reason: 'changed code' };
};

/**
 * The script's entry point. `always` lists repository paths (use repoPath) whose change selects everything.
 * Prints one line saying what was selected and returns the selected mutants.
 */
export const selectChanged = (mutants, { fileOf, patternsOf, always = [], env = process.env, log = console.log }) => {
  const base = env.MUTATION_BASE?.trim();
  if (!base) return mutants;
  const r = spawnSync('git', ['diff', '--unified=0', '--no-renames', '--no-color', base, 'HEAD'], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) {
    log(`mutation selection: cannot diff against ${base} (${(r.stderr || '').trim().split('\n')[0]}); every mutant runs`);
    return mutants;
  }
  const changed = parseDiff(r.stdout);
  const { selected, reason } = selectFrom(mutants, {
    changed, fileOf, patternsOf, always,
    contentOf: (file) => readFileSync(resolve(REPO, file), 'utf8'),
  });
  log(`mutation selection: ${selected.length} of ${mutants.length} mutants, ${reason} since ${base.slice(0, 12)}`);
  return selected;
};
