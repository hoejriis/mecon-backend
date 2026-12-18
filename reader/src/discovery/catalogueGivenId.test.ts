import { describe, expect, it } from 'vitest';
import { checkCatalogue, type Catalogue } from './catalogue';
import { CatalogueStore } from './catalogueStore';
import { enrolEndpoints } from './enrol';
import { keyOf, makeWorld, MemoryKv, signed, T0 } from './testkit.test-util';

// The id of a Deployment taken over from another peer: 16 random bytes, not the hash of its genesis key (cat-id-form).
const GIVEN = 'dep_5b0e7c19d4a2386f1e90ab34c7d58f26';
const OTHER_GIVEN = 'dep_9c41d6e0a7b3528f4d1e6a0b3c97f815';
const OWN = 'https://cloud.example.test';

const givenWorld = async (genesis = 'genesis-given') => {
  const w = await makeWorld(genesis);
  const given = (over: Partial<Catalogue> = {}, signer = genesis) => w.catalogue({ deployment_id: GIVEN, deployment_id_form: 'given', ...over }, signer);
  return { w, given };
};
const setup = async () => {
  const kv = new MemoryKv();
  return { kv, store: new CatalogueStore(kv, () => T0) };
};

describe('a given Deployment id: first contact (cat-given-pin)', () => {
  it('is accepted from the Reader\'s own origin, and the pair is held', async () => {
    const { given, w } = await givenWorld();
    const { store } = await setup();
    expect(await store.enrol(await given(), GIVEN, 'own_origin')).toEqual({ ok: true, version: 1, changed: true });
    expect(store.deploymentId).toBe(GIVEN);
    expect(store.catalogue!.genesis_key).toBe((await keyOf('genesis-given')).pub);
    expect(w.deploymentId).not.toBe(GIVEN);
  });

  it('is refused from any other source, and nothing is held', async () => {
    const { given } = await givenWorld();
    const { store, kv } = await setup();
    const doc = await given();
    expect(await store.enrol(doc, GIVEN, 'other')).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect(await store.enrol(doc, GIVEN)).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect(await checkCatalogue(doc, { now: T0, invitedDeployment: GIVEN })).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect(store.catalogue).toBeNull();
    expect(kv.map.size).toBe(0);
  });

  it('still has to be the Deployment the invitation names', async () => {
    const { given } = await givenWorld();
    expect(await checkCatalogue(await given({ deployment_id: OTHER_GIVEN }), { now: T0, invitedDeployment: GIVEN, source: 'own_origin' })).toEqual({ ok: false, reason: 'deployment_mismatch' });
    expect(await checkCatalogue(await given(), { now: T0, source: 'own_origin' })).toEqual({ ok: false, reason: 'deployment_mismatch' });
  });

  it('still needs a good signature and a chain from its genesis key', async () => {
    const { given } = await givenWorld();
    const ctx = { now: T0, invitedDeployment: GIVEN, source: 'own_origin' as const };
    expect(await checkCatalogue({ ...(await given()), version: 2 }, ctx)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await checkCatalogue(await given({}, 'root-2'), ctx)).toEqual({ ok: false, reason: 'bad_chain' });
    const link = await signed('genesis-given', { from: (await keyOf('genesis-given')).pub, to: (await keyOf('root-2')).pub });
    expect(await checkCatalogue(await given({ root_chain: [link] }, 'root-2'), ctx)).toEqual({ ok: true });
  });

  it('enrolEndpoints names the source: the fetched origin must be the Reader\'s own', async () => {
    const { given } = await givenWorld();
    const run = async (fromOrigin: string | undefined, ownOrigin: string) =>
      enrolEndpoints({ kv: new MemoryKv(), nowS: () => T0, doc: await given(), invitedDeployment: GIVEN, ownOrigin, fromOrigin, prime: () => [] });
    expect((await run(OWN, OWN)).result.ok).toBe(true);
    expect((await run('https://other.example.test', OWN)).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await run(undefined, OWN)).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await run(undefined, '')).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await run('', '')).result).toEqual({ ok: false, reason: 'given_id_unpinned' });
    expect((await run(OWN, OWN)).primed).toEqual([]);
  });
});

describe('a given Deployment id: once pinned (cat-given-pin)', () => {
  const pinned = async () => {
    const g = await givenWorld();
    const s = await setup();
    await s.store.enrol(await g.given(), GIVEN, 'own_origin');
    return { ...g, ...s };
  };

  it('accepts the same pair again, newer', async () => {
    const { store, given } = await pinned();
    expect((await store.accept(await given({ version: 2 }))).ok).toBe(true);
    expect(store.version).toBe(2);
  });

  it('refuses another id, with the held catalogue kept', async () => {
    const { store, given } = await pinned();
    expect(await store.accept(await given({ version: 2, deployment_id: OTHER_GIVEN }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    expect(store.version).toBe(1);
    expect(store.deploymentId).toBe(GIVEN);
  });

  it('refuses another genesis key under the same id', async () => {
    const { store } = await pinned();
    const { given } = await givenWorld('genesis-impostor');
    expect(await store.accept(await given({ version: 2 }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    expect(store.version).toBe(1);
  });

  it('refuses a catalogue that stops calling the id given, or calls it derived', async () => {
    const { store, given } = await pinned();
    expect(await store.accept(await given({ version: 2, deployment_id_form: 'derived' }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    expect(await store.accept(await given({ version: 2, deployment_id_form: undefined }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
  });

  it('refuses the catalogue of another Deployment, derived or given', async () => {
    const { store } = await pinned();
    const derived = await makeWorld('genesis-d2');
    expect(await store.accept(await derived.catalogue({ version: 2 }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
  });

  it('keeps the pair across a restart: the pin is read back from the stored record', async () => {
    const { kv, given } = await pinned();
    const again = new CatalogueStore(kv, () => T0);
    await again.load();
    expect(again.deploymentId).toBe(GIVEN);
    expect(await again.accept(await given({ version: 2, deployment_id: OTHER_GIVEN }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    const { given: impostor } = await givenWorld('genesis-impostor');
    expect(await again.accept(await impostor({ version: 2 }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    expect((await again.accept(await given({ version: 2 }))).ok).toBe(true);
  });

  it('keeps the genesis key as the pin after the root has been rotated: the pair is not the root key', async () => {
    const { store, given } = await pinned();
    const link = await signed('genesis-given', { from: (await keyOf('genesis-given')).pub, to: (await keyOf('root-2')).pub });
    expect((await store.accept(await given({ version: 2, root_chain: [link] }, 'root-2'))).ok).toBe(true);
    expect((await store.accept(await given({ version: 3, root_chain: [link] }, 'root-2'))).ok).toBe(true);
    const { given: impostor } = await givenWorld('genesis-impostor');
    expect(await store.accept(await impostor({ version: 4 }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
  });

  it('does not move on a refusal: a refused catalogue is not stored', async () => {
    const { kv, store, given } = await pinned();
    const before = JSON.stringify(kv.map.get('discovery:held:v1'));
    await store.accept(await given({ version: 2, deployment_id: OTHER_GIVEN }));
    expect(JSON.stringify(kv.map.get('discovery:held:v1'))).toBe(before);
  });
});

describe('a derived Deployment id is judged as before (cat-genesis, cat-id-form)', () => {
  it('is accepted with the form absent or explicit, from any source', async () => {
    const w = await makeWorld();
    const ctx = { now: T0, invitedDeployment: w.deploymentId };
    expect(await checkCatalogue(await w.catalogue(), ctx)).toEqual({ ok: true });
    expect(await checkCatalogue(await w.catalogue({ deployment_id_form: 'derived' }), ctx)).toEqual({ ok: true });
    expect(await checkCatalogue(await w.catalogue({ deployment_id_form: 'derived' }), { ...ctx, source: 'other' })).toEqual({ ok: true });
  });

  it('still refuses an id that is not the hash of the genesis key, declared derived or not declared', async () => {
    const { given } = await givenWorld();
    const ctx = { now: T0, invitedDeployment: GIVEN, source: 'own_origin' as const };
    expect(await checkCatalogue(await given({ deployment_id_form: undefined }), ctx)).toEqual({ ok: false, reason: 'genesis_mismatch' });
    expect(await checkCatalogue(await given({ deployment_id_form: 'derived' }), ctx)).toEqual({ ok: false, reason: 'genesis_mismatch' });
  });

  it('refuses a form that is neither', async () => {
    const w = await makeWorld();
    const ctx = { now: T0, invitedDeployment: w.deploymentId, source: 'own_origin' as const };
    for (const form of ['adopted', '', 'Given', null, 1, true]) {
      expect(await checkCatalogue(await w.catalogue({ deployment_id_form: form as never }), ctx), String(form)).toEqual({ ok: false, reason: 'unknown_id_form' });
    }
  });

  it('a client pinned to a derived id refuses a catalogue that names the id as given with another genesis key', async () => {
    const w = await makeWorld();
    const { store } = await setup();
    await store.enrol(await w.catalogue(), w.deploymentId);
    const impostor = await makeWorld('impostor');
    const relabelled = await impostor.catalogue({ version: 2, deployment_id: w.deploymentId, deployment_id_form: 'given' });
    expect(await store.accept(relabelled)).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    // Even the right genesis key may not change the form of a pinned derived id.
    expect(await store.accept(await w.catalogue({ version: 2, deployment_id_form: 'given' }))).toEqual({ ok: false, reason: 'pinned_pair_mismatch' });
    expect(store.version).toBe(1);
    expect((await store.accept(await w.catalogue({ version: 2 }))).ok).toBe(true);
  });

  it('a derived id re-labelled as given is refused on first contact from another source', async () => {
    const w = await makeWorld();
    expect(await checkCatalogue(await w.catalogue({ deployment_id_form: 'given' }), { now: T0, invitedDeployment: w.deploymentId, source: 'other' })).toEqual({ ok: false, reason: 'given_id_unpinned' });
  });
});
