#!/usr/bin/env node
// Regenerates the response fixtures of contracts/coverage-ingestion/v1 from the cases that name them
// (`expect.body_fixture`). The request fixtures and the error fixtures are written by hand. Run from contracts/:
//   node scripts/gen-coverage-ingestion-fixtures.mjs
// `npm test` then fails if a committed response fixture is not what its case produces.
import { validateCoverageIngestion } from '../validate-coverage-ingestion.mjs';

const r = validateCoverageIngestion({ write: true });
console.log(`wrote ${r.written.join(', ')}; ${r.failures} failures`);
process.exit(r.failures ? 1 : 0);
