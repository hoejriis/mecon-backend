import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface Found { scope: string; op: string; file: string; start: number; end: number; new: string; first: number; last: number }

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mutants-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function generate(files: Record<string, string>): Found[] {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return JSON.parse(execFileSync('node', ['scripts/mutants_ts.mjs', dir], { encoding: 'utf8' })) as Found[];
}

/** The source with one mutant applied, as scripts/mutation_run.py applies it (byte positions). */
function apply(text: string, m: Found): string {
  const raw = Buffer.from(text);
  return Buffer.concat([raw.subarray(0, m.start), Buffer.from(m.new), raw.subarray(m.end)]).toString();
}

describe('the generated mutants of TypeScript sources', () => {
  it.each([
    ['a < b', 'a <= b'], ['a <= b', 'a < b'], ['a > b', 'a >= b'], ['a >= b', 'a > b'],
    ['a === b', 'a !== b'], ['a !== b', 'a === b'], ['a && b', 'a || b'], ['a || b', 'a && b'], ['!a', 'a'],
  ])('%s becomes %s, after text that is not ASCII', (from, to) => {
    const text = `const s = 'æ';\nconst x = ${from};\n`;
    const found = generate({ 'a.ts': text });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: 'a.ts', scope: '', first: 2, last: 2 });
    expect(apply(text, found[0]!)).toBe(`const s = 'æ';\nconst x = ${to};\n`);
  });

  it('flips a returned boolean and a +=, leaves a call out, and names the function', () => {
    const text = 'class C {\n  m() { n += 1; void go(); await stop(); return true; }\n}\nconst f = () => { return false; };\n';
    const found = generate({ 'a.ts': text });
    expect(found.map((m) => [m.scope, m.op, apply(text, m).split('\n')[m.first - 1]])).toEqual([
      ['C.m', 'add', '  m() { n -= 1; void go(); await stop(); return true; }'],
      ['C.m', 'call', '  m() { n += 1; ; await stop(); return true; }'],
      ['C.m', 'call', '  m() { n += 1; void go(); ; return true; }'],
      ['C.m', 'return', '  m() { n += 1; void go(); await stop(); return false; }'],
      ['f', 'return', 'const f = () => { return true; };'],
    ]);
  });

  it('leaves out types, log calls, super() and the files that are not sources', () => {
    expect(generate({
      'a.ts': 'type T = A extends B ? 1 : 2;\nclass C extends D { constructor() { super(); console.warn(a && b); } }\n',
      'b.test.ts': 'go();', 'c.gen.ts': 'go();', 'd.d.ts': 'go();', 'test/e.ts': 'go();', 'f.js': 'go();',
    })).toEqual([]);
  });
});
