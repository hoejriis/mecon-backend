#!/usr/bin/env node
// The case counts in contracts/README.md ("Case counts"), from the case files. Documents link that table and keep no
// count of their own. `node scripts/case-counts.mjs` writes it, `--check` fails when it is not what the files hold
// (case-counts.test.mjs runs that check in `npm test`).
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const START = '<!-- case counts: written by scripts/case-counts.mjs -->'
export const END = '<!-- end of case counts -->'

/** The schema of the case files and the made-up world they run in. Any other JSON file there must hold cases. */
const NOT_CASES = /\.schema\.json$|^worlds?\.json$/

/** Each contract version with case files, as { contract, files: [[name, count], ...], total }, sorted by name. */
export function counts(root = ROOT) {
  const out = []
  for (const name of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    if (name === 'node_modules') continue
    for (const version of readdirSync(join(root, name)).filter((v) => /^v\d+$/.test(v)).sort()) {
      const dir = join(root, name, version, 'cases')
      if (!existsSync(dir)) continue
      const files = []
      for (const f of readdirSync(dir).filter((f) => f.endsWith('.json') && !NOT_CASES.test(f)).sort()) {
        const doc = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        const cases = Array.isArray(doc) ? doc : doc.cases
        if (!Array.isArray(cases)) throw new Error(`${name}/${version}/cases/${f} holds no list of cases`)
        files.push([f.replace(/\.json$/, ''), cases.length])
      }
      if (files.length) out.push({ contract: `${name}/${version}`, files, total: files.reduce((n, [, c]) => n + c, 0) })
    }
  }
  return out
}

export function table(rows) {
  return ['| Contract | Cases | By file |', '|---|---|---|',
    ...rows.map((r) => `| [\`${r.contract}\`](${r.contract}/) | ${r.total} | ${r.files.map(([f, n]) => `${f} ${n}`).join(', ')} |`)].join('\n')
}

/** `text` with the block between the two markers replaced by `block`. */
export function fill(text, block) {
  const a = text.indexOf(START), b = text.indexOf(END)
  if (a < 0 || b < a) throw new Error('contracts/README.md has no case count markers')
  return `${text.slice(0, a + START.length)}\n${block}\n${text.slice(b)}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = join(ROOT, 'README.md')
  const now = readFileSync(file, 'utf8')
  const want = fill(now, table(counts()))
  if (process.argv.includes('--check')) {
    if (now !== want) {
      console.error('contracts/README.md: the case counts are not what the case files hold; run node scripts/case-counts.mjs')
      process.exit(1)
    }
  } else if (now !== want) writeFileSync(file, want)
}
