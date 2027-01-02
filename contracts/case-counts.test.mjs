import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { START, END, counts, fill, table } from './scripts/case-counts.mjs'

test('the case counts in contracts/README.md are what the case files hold', () => {
  const text = readFileSync(new URL('./README.md', import.meta.url), 'utf8')
  assert.equal(text, fill(text, table(counts())), 'run node scripts/case-counts.mjs in contracts/')
})

test('cases are counted per file, a schema or world is not a case file and a file without a list is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'case-counts-'))
  try {
    const dir = join(root, 'thing', 'v1', 'cases')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(root, 'no-cases', 'v1'), { recursive: true })
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ cases: [{}, {}] }))
    writeFileSync(join(dir, 'a.json'), JSON.stringify([{}]))
    for (const f of ['cases.schema.json', 'world.json', 'worlds.json', 'README.md']) writeFileSync(join(dir, f), '{}')
    assert.deepEqual(counts(root), [{ contract: 'thing/v1', files: [['a', 1], ['b', 2]], total: 3 }])
    writeFileSync(join(dir, 'c.json'), '{"case": []}')
    assert.throws(() => counts(root), /c\.json holds no list of cases/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('only the block between the markers is replaced, and a text without them is refused', () => {
  assert.equal(fill(`before\n${START}\nold\n${END}\nafter\n`, 'new'), `before\n${START}\nnew\n${END}\nafter\n`)
  assert.throws(() => fill('no markers', 'new'), /no case count markers/)
})
