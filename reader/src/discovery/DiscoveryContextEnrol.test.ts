import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { enrolWith } from './DiscoveryContext';
import { makeWorld } from './testkit.test-util';

// The page's own enrolment entry: the origin it was loaded from is window.location.origin, and only a document read
// from there may bind a given Deployment id (cat-given-pin).
const GIVEN = 'dep_5b0e7c19d4a2386f1e90ab34c7d58f26';

describe('the page\'s enrolment of a given Deployment id', () => {
  it('names the origin the document was read from: only the page\'s own is accepted', async () => {
    const w = await makeWorld('genesis-given');
    const doc = await w.catalogue({ deployment_id: GIVEN, deployment_id_form: 'given' });
    const enrol = enrolWith();
    expect((await enrol(doc, GIVEN, 'https://cloud.example.test')).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await enrol(doc, GIVEN)).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await enrol(doc, GIVEN, window.location.origin)).result.ok).toBe(true);
  });
});
