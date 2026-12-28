import { describe, expect, it } from 'vitest';
import { catalogueState, checkCatalogue, CATALOGUE_GRACE_S, type Catalogue } from './catalogue';
import { CatalogueStore } from './catalogueStore';
import { deploymentIdOf, ed25519Available, verifyText } from './crypto';
import { jcs, signedText } from './jcs';
import { DAY, keyOf, makeWorld, MemoryKv, sign, signed, T0, wireVectors } from './testkit.test-util';

describe('wire vectors of the contract (w-01 to w-07)', () => {
  it('this runtime verifies Ed25519 with WebCrypto', async () => {
    expect(await ed25519Available()).toBe(true);
  });

  it('w-01: the Deployment id is derived from the genesis key', async () => {
    const v = wireVectors().find((x) => x.id === 'w-01')!;
    const genesis = v.keys.find((k: { label: string }) => k.label === v.deployment_genesis);
    expect(await deploymentIdOf(genesis.public_key)).toBe(v.deployment_id);
    expect(await deploymentIdOf(v.keys[1].public_key)).not.toBe(v.deployment_id);
    // The test keys made from the same seed rule are the vectors' keys.
    for (const k of v.keys) expect((await keyOf(k.label)).pub).toBe(k.public_key);
  });

  it('w-02..w-06: our canonical bytes equal the vector and its signature verifies; one flipped byte does not', async () => {
    const signedDocs = wireVectors().filter((x) => x.kind === 'signed_document');
    expect(signedDocs.map((v) => v.id)).toEqual(['w-02', 'w-03', 'w-04', 'w-05', 'w-06']);
    for (const v of signedDocs) {
      expect(signedText(v.document), v.id).toBe(v.jcs);
      expect(jcs({ ...v.document, signature: undefined }), v.id).toBe(v.jcs);
      expect(await verifyText(v.public_key, v.jcs, v.signature), v.id).toBe(true);
      expect(await verifyText(v.public_key, v.jcs + ' ', v.signature), `${v.id} text changed`).toBe(false);
      const bad = (v.signature[0] === 'A' ? 'B' : 'A') + v.signature.slice(1);
      expect(await verifyText(v.public_key, v.jcs, bad), `${v.id} signature changed`).toBe(false);
    }
  });

  it('w-03: the full catalogue of the vector passes the whole check from the genesis key, at enrolment', async () => {
    const v = wireVectors().find((x) => x.id === 'w-03')!;
    const doc = v.document as Catalogue;
    expect(await checkCatalogue(doc, { now: doc.issued_at + 1, invitedDeployment: doc.deployment_id })).toEqual({ ok: true });
    // The pinned key (a local, public-CA-less address) is in a full form only.
    expect(await checkCatalogue({ ...doc, form: 'public' }, { now: doc.issued_at + 1, invitedDeployment: doc.deployment_id })).toEqual({ ok: false, reason: 'address_in_public_form' });
  });

  it('w-04: the public catalogue of the vector passes too', async () => {
    const doc = wireVectors().find((x) => x.id === 'w-04')!.document as Catalogue;
    expect(await checkCatalogue(doc, { now: doc.issued_at + 1, invitedDeployment: doc.deployment_id })).toEqual({ ok: true });
  });
});

describe('verifying a catalogue', () => {
  it('accepts a signed catalogue of the invited Deployment', async () => {
    const w = await makeWorld();
    expect(await checkCatalogue(await w.catalogue(), { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: true });
  });

  it('refuses another Deployment, signed or not (cat-deployment)', async () => {
    const w = await makeWorld();
    const other = await makeWorld('genesis-other');
    const doc = await other.catalogue();
    expect(await checkCatalogue(doc, { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: false, reason: 'deployment_mismatch' });
    const store = new CatalogueStore(new MemoryKv(), () => T0);
    expect((await store.enrol(await w.catalogue(), w.deploymentId)).ok).toBe(true);
    // A valid, signed catalogue of another Deployment after enrolment.
    expect(await store.accept(doc)).toEqual({ ok: false, reason: 'deployment_mismatch' });
    expect(store.deploymentId).toBe(w.deploymentId);
  });

  it('refuses a document that carries the right id but another genesis key (cat-genesis)', async () => {
    const w = await makeWorld();
    const impostor = await makeWorld('impostor');
    // Signed by the impostor's own key, naming the invited id.
    const doc = await impostor.catalogue({ deployment_id: w.deploymentId });
    expect(await checkCatalogue(doc, { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: false, reason: 'genesis_mismatch' });
  });

  describe('a Deployment with a given id and an invitation that carries its genesis key (cat-genesis)', () => {
    const GIVEN = `dep_${'c0ffee00'.repeat(4)}`;

    it('accepts a catalogue whose genesis key is the invitation\'s, whatever its id', async () => {
      const w = await makeWorld();
      const doc = await w.catalogue({ deployment_id: GIVEN });
      expect(w.deploymentId).not.toBe(GIVEN);
      expect(await checkCatalogue(doc, { now: T0, invitedDeployment: GIVEN, invitedGenesis: w.genesisKey })).toEqual({ ok: true });
      const store = new CatalogueStore(new MemoryKv(), () => T0);
      expect((await store.enrol(doc, GIVEN, w.genesisKey)).ok).toBe(true);
      // Enrolled, a later catalogue of the same id is judged by the root held, not by the id.
      expect((await store.accept(await w.catalogue({ deployment_id: GIVEN, version: 2 }))).ok).toBe(true);
      expect(store.deploymentId).toBe(GIVEN);
    });

    it('refuses another genesis key, and a given id when the invitation names no genesis key', async () => {
      const w = await makeWorld();
      const other = await makeWorld('other-genesis');
      const doc = await w.catalogue({ deployment_id: GIVEN });
      expect(await checkCatalogue(doc, { now: T0, invitedDeployment: GIVEN, invitedGenesis: other.genesisKey })).toEqual({ ok: false, reason: 'genesis_mismatch' });
      expect(await checkCatalogue(doc, { now: T0, invitedDeployment: GIVEN })).toEqual({ ok: false, reason: 'genesis_mismatch' });
      expect(await checkCatalogue(doc, { now: T0, invitedDeployment: GIVEN, invitedGenesis: null })).toEqual({ ok: false, reason: 'genesis_mismatch' });
      const store = new CatalogueStore(new MemoryKv(), () => T0);
      expect(await store.enrol(doc, GIVEN)).toEqual({ ok: false, reason: 'genesis_mismatch' });
      expect(store.version).toBe(0);
    });

    it('still needs the Deployment id of the invitation, the chain and the signature', async () => {
      const w = await makeWorld();
      const doc = await w.catalogue({ deployment_id: GIVEN });
      expect(await checkCatalogue(doc, { now: T0, invitedDeployment: w.deploymentId, invitedGenesis: w.genesisKey })).toEqual({ ok: false, reason: 'deployment_mismatch' });
      expect(await checkCatalogue(await w.catalogue({ deployment_id: GIVEN }, 'root-2'), { now: T0, invitedDeployment: GIVEN, invitedGenesis: w.genesisKey })).toEqual({ ok: false, reason: 'bad_chain' });
      expect(await checkCatalogue({ ...doc, version: 9 }, { now: T0, invitedDeployment: GIVEN, invitedGenesis: w.genesisKey })).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('a derived id is accepted with the genesis key, and refused with another one', async () => {
      const w = await makeWorld();
      const other = await makeWorld('other-genesis');
      expect(await checkCatalogue(await w.catalogue(), { now: T0, invitedDeployment: w.deploymentId, invitedGenesis: w.genesisKey })).toEqual({ ok: true });
      expect(await checkCatalogue(await w.catalogue(), { now: T0, invitedDeployment: w.deploymentId, invitedGenesis: other.genesisKey })).toEqual({ ok: false, reason: 'genesis_mismatch' });
    });
  });

  it('refuses a signature that does not verify, a tampered body and a missing signature (cat-signed)', async () => {
    const w = await makeWorld();
    const doc = await w.catalogue();
    const ctx = { now: T0, invitedDeployment: w.deploymentId };
    expect(await checkCatalogue({ ...doc, version: 2 }, ctx)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await checkCatalogue({ ...doc, endpoints: [{ ...doc.endpoints[1]!, origin: 'https://evil.example.test' }, ...doc.endpoints.slice(2)] }, ctx)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await checkCatalogue({ ...doc, signature: 'x'.repeat(86) }, ctx)).toEqual({ ok: false, reason: 'bad_signature' });
    const unsigned: Record<string, unknown> = { ...doc };
    delete unsigned.signature;
    expect(await checkCatalogue(unsigned, ctx)).toEqual({ ok: false, reason: 'malformed' });
    // Signed by a key that is not the root the document names.
    const wrong = { ...doc, signature: await sign('instance-cloud', doc as unknown as Record<string, unknown>) };
    expect(await checkCatalogue(wrong, ctx)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('follows the root chain from the genesis key, and refuses a broken or foreign one (cat-chain, cat-rotation)', async () => {
    const w = await makeWorld();
    const link = await signed('genesis', { from: (await keyOf('genesis')).pub, to: (await keyOf('root-2')).pub });
    const good = await w.catalogue({ root_chain: [link] }, 'root-2');
    expect(await checkCatalogue(good, { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: true });
    // No chain from the genesis key to the signer.
    expect(await checkCatalogue(await w.catalogue({}, 'root-2'), { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: false, reason: 'bad_chain' });
    // A link signed by someone else.
    const forged = { ...link, signature: await sign('root-2', { from: link.from, to: link.to }) };
    expect(await checkCatalogue(await w.catalogue({ root_chain: [forged] }, 'root-2'), { now: T0, invitedDeployment: w.deploymentId })).toEqual({ ok: false, reason: 'bad_chain' });
  });

  it('a client enrolled earlier follows the links from the root it holds; an old root is refused once replaced', async () => {
    const w = await makeWorld();
    const kv = new MemoryKv();
    const store = new CatalogueStore(kv, () => T0);
    expect((await store.enrol(await w.catalogue(), w.deploymentId)).ok).toBe(true);
    const link = await signed('genesis', { from: (await keyOf('genesis')).pub, to: (await keyOf('root-2')).pub });
    expect((await store.accept(await w.catalogue({ version: 2, root_chain: [link] }, 'root-2'))).ok).toBe(true);
    // Root 2 is now held: the old root no longer signs a catalogue.
    expect(await store.accept(await w.catalogue({ version: 3 }, 'genesis'))).toEqual({ ok: false, reason: 'unknown_root' });
    // A signer with no chain from the root held.
    expect(await store.accept(await w.catalogue({ version: 3 }, 'root-3'))).toEqual({ ok: false, reason: 'unknown_root' });
    expect(store.version).toBe(2);
  });

  it('refuses insecure origins, a path in an origin, duplicate ids, unknown kinds, too many endpoints and a long validity', async () => {
    const w = await makeWorld();
    const ctx = { now: T0, invitedDeployment: w.deploymentId };
    const e = w.endpoints;
    expect(await checkCatalogue(await w.catalogue({ endpoints: [{ ...e[1]!, origin: 'http://cloud.example.test' }] }), ctx)).toEqual({ ok: false, reason: 'insecure_origin' });
    expect(await checkCatalogue(await w.catalogue({ endpoints: [{ ...e[1]!, origin: 'https://cloud.example.test/api' }] }), ctx)).toEqual({ ok: false, reason: 'origin_has_path' });
    expect(await checkCatalogue(await w.catalogue({ endpoints: [e[1]!, e[1]!] }), ctx)).toEqual({ ok: false, reason: 'duplicate_endpoint' });
    expect(await checkCatalogue(await w.catalogue({ endpoints: [{ ...e[1]!, kind: 'relay' as never }] }), ctx)).toEqual({ ok: false, reason: 'unknown_kind' });
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...e[1]!, id: `ep-${i}` }));
    expect(await checkCatalogue(await w.catalogue({ endpoints: nine }), ctx)).toEqual({ ok: false, reason: 'too_many_endpoints' });
    expect(await checkCatalogue(await w.catalogue({ expires_at: T0 + 31 * DAY }), ctx)).toEqual({ ok: false, reason: 'validity_too_long' });
  });

  it('refuses a document already expired when fetched (cat-expiry)', async () => {
    const w = await makeWorld();
    expect(await checkCatalogue(await w.catalogue(), { now: T0 + 30 * DAY, invitedDeployment: w.deploymentId })).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('the verified store', () => {
  const setup = async (clock = { now: T0 }) => {
    const w = await makeWorld();
    const kv = new MemoryKv();
    const store = new CatalogueStore(kv, () => clock.now);
    return { w, kv, store, clock };
  };

  it('never accepts an older version than the one held, and keeps the held one (cat-rollback)', async () => {
    const { w, store } = await setup();
    expect((await store.enrol(await w.catalogue({ version: 5 }), w.deploymentId)).ok).toBe(true);
    expect(await store.accept(await w.catalogue({ version: 4 }))).toEqual({ ok: false, reason: 'rollback' });
    expect(store.version).toBe(5);
    expect((await store.accept(await w.catalogue({ version: 6 }))).ok).toBe(true);
    expect(store.version).toBe(6);
  });

  it('the same version again is accepted only if identical; a different document under it is a conflict', async () => {
    const { w, store } = await setup();
    await store.enrol(await w.catalogue({ version: 5 }), w.deploymentId);
    const again = await store.accept(await w.catalogue({ version: 5 }));
    expect(again).toEqual({ ok: true, version: 5, changed: false });
    const other = await w.catalogue({ version: 5, endpoints: w.endpoints.slice(1) });
    expect(await store.accept(other)).toEqual({ ok: false, reason: 'version_conflict' });
    // An expiry-only extension at the same version is refused everywhere (it changes the canonical form).
    expect(await store.accept(await w.catalogue({ version: 5, expires_at: T0 + 20 * DAY }))).toEqual({ ok: false, reason: 'version_conflict' });
    expect(store.catalogue!.endpoints).toHaveLength(3);
  });

  it('keeps using the endpoints of an expired catalogue; none once it is dead (cat-expiry)', async () => {
    const { w, store, clock } = await setup();
    await store.enrol(await w.catalogue(), w.deploymentId);
    expect(store.state()).toBe('valid');
    clock.now = T0 + 31 * DAY;
    expect(store.state()).toBe('stale');
    expect(store.endpoints().map((e) => e.id)).toEqual(['ep-local', 'ep-cloud', 'ep-proxy']);
    clock.now = T0 + 30 * DAY + CATALOGUE_GRACE_S;
    expect(store.state()).toBe('dead');
    expect(store.endpoints()).toEqual([]);
    expect(catalogueState(null, T0)).toBe('none');
  });

  it('forgets a revoked instance with every endpoint of it, and an absent endpoint', async () => {
    const { w, store } = await setup();
    await store.enrol(await w.catalogue(), w.deploymentId);
    await store.accept(await w.catalogue({ version: 2, revoked_instances: ['L1'] }));
    expect(store.endpoints().map((e) => e.id)).toEqual(['ep-cloud']);
    await store.accept(await w.catalogue({ version: 3, endpoints: [w.endpoints[1]!] }));
    expect(store.endpoints().map((e) => e.id)).toEqual(['ep-cloud']);
  });

  it('a public form never removes an entry only the full form carries, unless its instance is revoked (cat-forms)', async () => {
    const { w, store } = await setup();
    const lan = { ...w.endpoints[0]!, id: 'ep-lan', origin: 'https://192.168.1.20:8443', tls: { mode: 'pinned_spki' as const, pins: ['J_bl_7N4oiJzyWf3o0nar2yvI72MKs_C8wt1TB_uPRk'] } };
    await store.enrol(await w.catalogue({ endpoints: [...w.endpoints, lan] }), w.deploymentId);
    await store.accept(await w.catalogue({ version: 2, form: 'public', endpoints: w.endpoints }));
    expect(store.endpoints().map((e) => e.id)).toContain('ep-lan');
    await store.accept(await w.catalogue({ version: 3, form: 'public', endpoints: w.endpoints, revoked_instances: ['L1'] }));
    expect(store.endpoints().map((e) => e.id)).toEqual(['ep-cloud']);
  });

  it('survives a restart: the held catalogue is read back and still judges the next one', async () => {
    const { w, kv, store } = await setup();
    await store.enrol(await w.catalogue({ version: 5 }), w.deploymentId);
    const again = new CatalogueStore(kv, () => T0);
    await again.load();
    expect(again.version).toBe(5);
    expect(await again.accept(await w.catalogue({ version: 4 }))).toEqual({ ok: false, reason: 'rollback' });
    const junk = new MemoryKv();
    junk.map.set('discovery:held:v1', { doc: 'nonsense' });
    const none = new CatalogueStore(junk, () => T0);
    await none.load();
    expect(none.catalogue).toBeNull();
  });
});
