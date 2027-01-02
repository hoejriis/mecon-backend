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
 *
 * On a pull request (GITHUB_EVENT_NAME=pull_request) a selection of every mutant whose only cause is a changed
 * mutation script (a `mutation*` .mjs or .py file directly in a `scripts/` directory, see isScript; the script's own
 * file outside its list included) runs a sample instead (see `sample`): what the rest of the change selects, the
 * list entries the change touches, and one in SAMPLE_EVERY of the others, chosen by a seed from the head commit
 * (MUTATION_SEED, else HEAD), so a re-run of the same commit runs the same sample. A changed test, helper, fixture
 * or contract file still selects every mutant, as do a full run (MUTATION_BASE unset) and MUTATION_SAMPLE=off. A
 * script that asks for `detail` (device management) samples by its own rule, and caps the mutants it adds through its
 * reach map with `capReach`. The same rule, without the reach part, is in
 * scripts/mutation_select.py for the Python scripts.
 *
 * A merge-train candidate (a push to `refs/heads/train/*`, see isCandidate) samples as a pull request does, and more: it
 * runs the changed-line mutants once per batch, and whole sets belong to the nightly and manual runs (Issue #583). There
 * a selection of every mutant runs a capped sample whatever caused it, a changed test, helper, fixture or contract file
 * included: the mutants whose edit overlaps a changed line, the list entries the change touches, and one in SAMPLE_EVERY
 * of the others, by the same seed. MUTATION_SAMPLE=off turns it off. `detail` scripts keep their own rule, and a diff
 * that cannot be read still selects every mutant. The Python scripts do not have this candidate rule.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  if (wantsSample(env, { wide, detail, count: mutants.length })) {
    const seed = env.MUTATION_SEED?.trim() || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim();
    const candidate = isCandidate(env);
    const got = sample(mutants, {
      changed, fileOf, patternsOf, always, allIds, seed, candidate, contentOf: (file) => readFileSync(resolve(REPO, file), 'utf8'),
    });
    if (got) {
      const [r, e, h] = got.parts;
      log(`mutation selection: ${candidate ? 'a train candidate, so a capped sample runs' : 'only mutation scripts changed, so a sample runs'}: sampled ${got.selected.length} of ${mutants.length} (rest of the change ${r}, changed entries ${e}, one in ${SAMPLE_EVERY} of the others by seed ${seed.slice(0, 12)} ${h}); full-ci or a manual run runs every mutant`);
      return got.selected;
    }
  }
  return detail ? { selected, reach, wide } : selected;
};

// ---- the sample of a pull request that changes only mutation scripts (Issue #337), and of a train candidate (#583) ----

export const SAMPLE_EVERY = 20;

/** Whether this run is a merge-train candidate: a push to a `train/*` branch. */
export const isCandidate = (env) =>
  env.GITHUB_EVENT_NAME === 'push' && Boolean(env.GITHUB_REF?.startsWith('refs/heads/train/'));

/** Whether a selection is replaced by a sample: a pull request or a candidate, every mutant selected, no `detail`, no opt-out. */
export const wantsSample = (env, { wide, detail, count }) =>
  Boolean(!detail && wide && count && (env.GITHUB_EVENT_NAME === 'pull_request' || isCandidate(env)) && env.MUTATION_SAMPLE?.trim() !== 'off');

/**
 * A mutation script, by name: a `mutation.*`, `mutation-*` or `mutation_*` .mjs or .py file directly in a `scripts/`
 * directory (a set's script, the Python selector and harness helpers). Any other file there, a fixture generator such as
 * gen-job-dispatch-fixtures.mjs above all, makes fixtures, so a change to it keeps every mutant.
 */
export const isScript = (path) => /^(?:[^/]+\/)?scripts\/mutation(?:[-_][^/]*)?\.(?:mjs|py)$/.test(path);

/** The ids of the list entries whose lines `ranges` touch, whatever else changed; empty when the list is not read. */
export const touchedEntries = (content, ranges) => {
  if (ranges === 'all' || content == null) return new Set();
  const span = listSpan(content);
  const spans = span && entrySpans(content, span);
  const ids = new Set();
  for (const [id, s] of spans ?? []) if (overlaps(ranges, s)) ids.add(id);
  return ids;
};

/** The seeded hash of a mutant id, as a BigInt. */
export const seeded = (seed, id) => BigInt(`0x${createHash('sha256').update(`${seed}:${id}`).digest('hex')}`);

/**
 * The sample that replaces a selection of every mutant on a pull request, or null when that selection has a cause
 * other than a changed mutation script (then every mutant runs). The union of what the change without its script
 * files selects, the entries a changed script's list has touched, and the mutants whose seeded hash is 0 modulo
 * `every` (at least one, the lowest hash). Returns { selected (in list order), parts: [rest, entries, seeded] }, each
 * part counting only mutants not counted before. With `candidate` the cause does not matter and it is never null for a
 * changed `always` file: "what the change without its script files selects" is then its changed lines alone.
 */
export const sample = (mutants, { changed, contentOf, fileOf, patternsOf, always = [], allIds = null, idOf = (m) => m.id, seed = '', every = SAMPLE_EVERY, candidate = false }) => {
  const covered = always.filter((p) => changed.has(p));
  if (!covered.length) return null;
  // The change without its script files: when it selects every mutant (a test, helper or fixture among the `always`
  // files, or a changed line on every mutant), so does the pull request.
  const rest = new Map([...changed].filter(([p]) => !isScript(p)));
  // A candidate leaves the `always` files out here, so only the changed lines count (Issue #583).
  const byRest = selectFrom(mutants, { changed: rest, contentOf, fileOf, patternsOf, always: candidate ? [] : always, allIds, idOf });
  if (!candidate && byRest.selected.length === mutants.length) return null;
  const entries = new Set();
  for (const p of covered) if (isScript(p)) for (const id of touchedEntries(contentOf(p), changed.get(p))) entries.add(id);
  const chosen = new Set(byRest.selected);
  const parts = [byRest.selected.length, 0, 0];
  for (const m of mutants) if (!chosen.has(m) && entries.has(idOf(m))) { chosen.add(m); parts[1]++; }
  const hash = new Map(mutants.map((m) => [m, seeded(seed, idOf(m))]));
  const hashed = [...mutants].sort((a, b) => (hash.get(a) < hash.get(b) ? -1 : hash.get(a) > hash.get(b) ? 1 : 0));
  for (const m of hashed) if (!chosen.has(m) && hash.get(m) % BigInt(every) === 0n) { chosen.add(m); parts[2]++; }
  if (!chosen.size) { chosen.add(hashed[0]); parts[2] = 1; }
  return { selected: mutants.filter((m) => chosen.has(m)), parts };
};

/**
 * The cap on the mutants a script adds because their tests execute a changed line of a test or helper (`extra`, from its
 * reach map): one twentieth of the set (`total` mutants), rounded up. At or below it all of them run; above it, the ones
 * with the lowest seeded hash do, in list order, and the nightly rotation runs the rest. The mutants the change selects
 * by itself (changed lines, changed list entries) are not passed here, so they are never dropped.
 */
export const capReach = (extra, { total, seed = '', every = SAMPLE_EVERY, idOf = (m) => m.id }) => {
  const cap = Math.ceil(total / every);
  if (extra.length <= cap) return extra;
  const ranked = extra.map((m) => [seeded(seed, idOf(m)), m]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const kept = new Set(ranked.slice(0, cap).map(([, m]) => m));
  return extra.filter((m) => kept.has(m));
};
