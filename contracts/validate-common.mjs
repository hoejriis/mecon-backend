// Shared by the contract validators: the README must reference every schema and fixture (and nothing that is
// not there), and README and fixtures carry no host name, issue-style number or literal token. Also which
// contracts are named by their major version alone.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// These contracts are named by their major version alone in case files and pins, so that a draft bump changes
// the contract's own document and nothing else. Every other contract is named by its full version.
export const MAJOR_ONLY = new Set(['mecon-reader-api', 'mecon-device-management', 'mecon-reader-core', 'mecon-session-lookup']);
export const majorOf = (version) => String(version).split('.')[0];
export const pinnedVersion = (name, version) => (MAJOR_ONLY.has(name) ? majorOf(version) : String(version));

export function checkReadme(dir, schemaFiles, fail) {
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const fixtureFiles = readdirSync(join(dir, 'fixtures')).filter((f) => f.endsWith('.json')).sort();
  for (const f of schemaFiles) if (!readme.includes(`schemas/${f}`)) fail(`README.md does not reference schemas/${f}`);
  for (const f of fixtureFiles) if (!readme.includes(`fixtures/${f}`)) fail(`fixture not referenced by README.md: ${f}`);
  if (!readme.includes('fixtures.schema.json')) fail('README.md does not reference fixtures.schema.json');
  for (const m of readme.matchAll(/fixtures\/([A-Za-z0-9_.-]+\.json)/g)) {
    if (!fixtureFiles.includes(m[1])) fail(`README.md references a fixture that does not exist: ${m[1]}`);
  }
  const scanned = [['README.md', readme], ...fixtureFiles.map((f) => [`fixtures/${f}`, readFileSync(join(dir, 'fixtures', f), 'utf8')])];
  for (const [name, text] of scanned) {
    if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
    if (/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|cloud|dk|net|org|io|local|lan|invalid)\b/i.test(text)) fail(`${name}: contains a host name`);
    if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
  }
  return fixtureFiles;
}
