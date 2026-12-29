// Shared by the generators of the settings and fleet scopes contract: where the contract lives, and writing a generated file, or,
// with --check, comparing it with the committed one and recording a difference.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DIR = join(ROOT, 'settings-scopes/v1');
export const CHECK = process.argv.includes('--check');
export const differences = [];

export function emit(rel, text) {
  const path = join(DIR, rel);
  if (!CHECK) { writeFileSync(path, text); return; }
  let current = null;
  try { current = readFileSync(path, 'utf8'); } catch { /* missing */ }
  if (current !== text) differences.push(rel);
}

export const readJson = (rel) => JSON.parse(readFileSync(join(DIR, rel), 'utf8'));
