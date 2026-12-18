import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { enrolFromBootstrapWith, enrolWith } from './DiscoveryContext';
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

  it('the bootstrap path: a catalogue read from the page\'s own origin pins a given id; an invitation to another host is refused', async () => {
    const w = await makeWorld('genesis-given');
    const doc = await w.catalogue({ deployment_id: GIVEN, deployment_id_form: 'given' });
    const seen: string[] = [];
    const real = window.fetch;
    window.fetch = (async (url: string) => { seen.push(String(url)); return new Response(JSON.stringify(doc), { status: 200 }); }) as typeof fetch;
    try {
      const enrol = enrolFromBootstrapWith();
      expect((await enrol('https://cloud.example.test', GIVEN, 'AbCdEfGhIjKlMnOpQrSt_-')).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
      expect((await enrol(window.location.origin, GIVEN)).result.ok).toBe(true);
      expect(seen).toEqual(['https://cloud.example.test/.well-known/mecon/endpoints/v1/catalogue', `${window.location.origin}/.well-known/mecon/endpoints/v1/catalogue`]);
    } finally {
      window.fetch = real;
    }
  });
});
