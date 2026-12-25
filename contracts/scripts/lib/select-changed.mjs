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
 *     against. A change that only weakens a test is what mutation testing exists to catch. Two exceptions:
 *       - a change to the script's own file (the first `always` entry) that lies wholly inside its mutant list selects
 *         only the entries it touches (see changedEntries); a change anywhere else in the script selects everything;
 *       - a path the script names as `narrow` (with `detail`) does not select everything here: selectChanged returns
 *         its changed lines as `reach`, and the script selects the mutants whose tests reach them once it has its
 *         reach map (device management). A script that cannot do that must select everything.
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
 * The lines (1-based, inclusive) strictly inside a script's mutant list: from the line after the one that ends in
 * `const MUTANTS = [` (or `const ALL = [`) to the line before the first later line that is exactly `];`. Null when
 * there is no such list.
 */
export const listSpan = (content) => {
  const lines = content.split('\n');
  const open = lines.findIndex((l) => /\bconst (?:MUTANTS|ALL) = \[\s*$/.test(l));
  if (open < 0) return null;
  const close = lines.findIndex((l, i) => i > open && l === '];');
  return close < 0 ? null : [open + 2, close];
};

/**
 * Map<id, [first, last]>: the lines of each entry of the list, or null when the list is not in the one shape this
 * reads. Every top-level line of the list (two spaces of indent, not a comment) must start an entry, written
 * `  M('id'` / `  M("id"` or `  { id: 'id'`; an entry runs to the line before the next one starts (or to the end of the
 * list). A top-level line written any other way (`v(...)`, a spread, a helper call) or an id that occurs twice makes
 * it null, since a change there could not be told apart from a change to some other entry.
 */
export const entrySpans = (content, span) => {
  const lines = content.split('\n');
  const starts = [];
  for (let n = span[0]; n <= span[1]; n++) {
    const line = lines[n - 1];
    if (!/^  \S/.test(line) || line.startsWith('  //')) continue;
    const m = /^  (?:M\(|\{ ?id: ?)(['"])([^'"]+)\1/.exec(line);
    if (!m) return null;
    starts.push([n, m[2]]);
  }
  const spans = new Map();
  for (const [k, [n, id]] of starts.entries()) {
    if (spans.has(id)) return null;
    spans.set(id, [n, k + 1 < starts.length ? starts[k + 1][0] - 1 : span[1]]);
  }
  return spans;
};

/**
 * The ids of the list entries that `ranges` (changed lines of a script's own file) touch, or null when the change is
 * not wholly inside entries of the list: a new file, a line outside the list, the list's own first or last line, or a
 * line before the first entry. Null means every mutant runs.
 */
export const changedEntries = (content, ranges, known = null) => {
  if (ranges === 'all') return null;
  const span = listSpan(content);
  if (!span) return null;
  const spans = entrySpans(content, span);
  if (!spans || !spans.size) return null;
  // With the script's real ids (at run time): an entry this did not read as a mutant means the shape is not understood.
  if (known && [...spans.keys()].some((id) => !known.has(id))) return null;
  const first = Math.min(...[...spans.values()].map(([a]) => a));
  if (ranges.some(([a, b]) => a < first || b > span[1])) return null;
  const ids = new Set();
  for (const [id, s] of spans) if (overlaps(ranges, s)) ids.add(id);
  return ids;
};

/** The script's own file: the first `always` entry when it is a mutation-*.mjs script. */
const selfOf = (always) => (always.length && /(^|\/)mutation-[^/]+\.mjs$/.test(always[0]) ? always[0] : null);

/**
 * The pure rule. `mutants[i]` has edits in `fileOf(m)` (a repository path) with patterns `patternsOf(m)`.
 * Returns { selected, reason, reach, wide }; reach is empty unless a narrow path changed, and wide is true when a
 * change selected every mutant (a file of `always` that is neither narrow nor inside the list).
 */
export const selectFrom = (mutants, { changed, contentOf, fileOf, patternsOf, always = [], narrow = [], idOf = (m) => m.id, allIds = null }) => {
  const self = selfOf(always);
  // Every id of the script (before any MUTATION_ONLY filter), else the ids of the mutants given.
  const known = new Set(allIds ?? mutants.map(idOf));
  const entries = new Set();
  const reach = new Map();
  for (const p of always.filter((x) => changed.has(x))) {
    const own = p === self ? changedEntries(contentOf(p), changed.get(p), known) : null;
    if (own) for (const id of own) entries.add(id);
    else if (narrow.includes(p) && changed.get(p) !== 'all') reach.set(p, changed.get(p));
    else return { selected: mutants, reason: `${p} changed, so every mutant runs`, reach: new Map(), wide: true };  // every return carries reach: the caller reads reach.size
  }
  const selected = mutants.filter((m) => {
    if (entries.has(idOf(m))) return true;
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
  const why = [entries.size && `${entries.size} changed list entries`, reach.size && `tests or helpers changed (${[...reach.keys()].join(', ')}), mutants they reach to follow`].filter(Boolean);
  return { selected, reason: ['changed code', ...why].join('; '), reach, wide: false };
};

/**
 * The script's entry point. `always` lists repository paths (use repoPath) whose change selects everything.
 * Prints one line saying what was selected and returns the selected mutants.
 */
export const selectChanged = (mutants, { fileOf, patternsOf, always = [], narrow = [], detail = false, allIds = null, env = process.env, log = console.log }) => {
  const whole = (wide) => (detail ? { selected: mutants, reach: new Map(), wide } : mutants);
  const base = env.MUTATION_BASE?.trim();
  if (!base) return whole(false);
  const r = spawnSync('git', ['diff', '--unified=0', '--no-renames', '--no-color', base, 'HEAD'], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) {
    log(`mutation selection: cannot diff against ${base} (${(r.stderr || '').trim().split('\n')[0]}); every mutant runs`);
    return whole(true);
  }
  const changed = parseDiff(r.stdout);
  const { selected, reason, reach, wide } = selectFrom(mutants, {
    changed, fileOf, patternsOf, always, allIds, narrow: detail ? narrow : [],
    contentOf: (file) => readFileSync(resolve(REPO, file), 'utf8'),
  });
  log(`mutation selection: ${selected.length} of ${mutants.length} mutants, ${reason} since ${base.slice(0, 12)}`);
  return detail ? { selected, reach, wide } : selected;
};
