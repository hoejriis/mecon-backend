// Generates fixtures/*.json (but examples.json): the answers the cases mark as fixtures, replayed through the reference.
// Run by gen-device-management.mjs, after the case files are written.
import { emit, CHECK, DIR } from './common.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { produceFixtures } from '../../validate-device-management.mjs';

if (CHECK || existsSync(join(DIR, 'cases/world.json'))) {
  const { fixtures, errors } = produceFixtures(DIR);
  if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
  for (const [name, body] of Object.entries(fixtures)) emit(`fixtures/${name}.json`, JSON.stringify(body, null, 1) + '\n');
}
