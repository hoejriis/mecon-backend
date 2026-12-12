// Generates fixtures/examples.json: a golden document of each kind the schemas describe, made by the reference in a small world, and
// documents the schemas must refuse. Run by gen-join-recovery.mjs.
import { emit } from './common.mjs';
import { JoinWorld, Joiner, makePackage, PARAMS, pub } from '../../join-recovery-reference.mjs';

const w = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'local' } }, links: [['peer-a', 'peer-b']], admins: ['admin-1'], users: [{ id: 'user-1' }] });
const a = w.peers['peer-a'];
const inv = a.createInvitation({ admin: 'admin-1', kind: 'local', signer: true });
const n = new Joiner(w, { id: 'peer-n', kind: 'local' });
const hello = a.serveHello({ deployment_id: inv.invitation.deployment_id, nonce: 'jn-peer-n-1', audience: 'peer-n' });
n.hello(inv.invitation, 'peer-a');
const present = { deployment_id: inv.invitation.deployment_id, code_id: inv.invitation.code_id, inviting_instance: 'peer-a', instance_id: 'peer-n', kind: 'local', instance_key: pub('ik:peer-n'), challenge: hello.challenge };
const req = { ...present, code: inv.pairing_code, proof: 'sig:00000000000000000000000000000000' };
n.present({ code: inv.pairing_code });
const pending = [...a.pending.values()][0];
a.approve(pending.join_id, 'admin-1', { fingerprint: pending.fingerprint });
const approval = a.fed.value('peer', 'peer-n').approval;
const report = w.peers['peer-b'].vectorReport();
const pkg = makePackage({ doc: a.doc, passphrase: 'correct horse', id: 'pkg-1', now: 0, endpoints: a.doc.endpoints.map((e) => e.origin).slice(0, 2) });
const wipeReport = (() => { const b = { instance_id: 'peer-b', final_seq: 5, at: 100 }; return { ...b, signature: 'sig:00000000000000000000000000000000' }; })();
const w2 = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' } }, links: [], admins: ['admin-1'], users: [{ id: 'user-1' }] });
w2.backup('peer-a', 'bk1');
const backup = w2.owner.backups.bk1;
const w3 = new JoinWorld({ peers: { 'peer-a': { kind: 'cloud' }, 'peer-b': { kind: 'local' } }, links: [['peer-a', 'peer-b']], admins: ['admin-1'], users: [{ id: 'user-1' }] });
w3.peers['peer-a'].rotateRoot();
const authority = JSON.parse(JSON.stringify(w3.peers['peer-a'].auth));
const authoritySet = JSON.parse(authority.authority_set);
const rotation = JSON.parse(authority.statements[0].rotation);
const recoveryRequest = { deployment_id: w2.depId, host: 'peer-r', kind: 'local', backup_digest: backup.digest, known: ['peer-x'], holder: 'owner' };

const golden = {
  invitation: inv.invitation,
  hello_answer: { doc: hello.doc, identity: hello.identity, challenge: hello.challenge },
  present: req,
  pending: { ...pending },
  approval,
  approve_request: { join_id: pending.join_id, fingerprint: pending.fingerprint.toLowerCase().replaceAll('-', ' ') },
  vector_report: report,
  package: pkg,
  wipe_report: wipeReport,
  revoke_confirmation: { by: 'admin-1', at: 200, action: 'revoke_retired_key' },
  backup,
  recovery_request: recoveryRequest,
  authority_set: authoritySet,
  rotation,
  device_authority: authority,
  sealed_root: backup.sealed_root,
};
const bad = (schema, doc) => ({ schema, doc });
const without = (o, k) => { const c = { ...o }; delete c[k]; return c; };
const invalid = {
  invitation_carrying_the_code: bad('invitation', { ...inv.invitation, code: inv.pairing_code }),
  invitation_for_a_proxy: bad('invitation', { ...inv.invitation, kind: 'proxy' }),
  invitation_without_lowest_version: bad('invitation', without(inv.invitation, 'min_catalogue_version')),
  invitation_with_http_origin: bad('invitation', { ...inv.invitation, origin: 'http://peer-a.example.org' }),
  invitation_for_a_short_deployment_id: bad('invitation', { ...inv.invitation, deployment_id: 'dep_abc' }),
  hello_answer_without_challenge: bad('hello_answer', without(golden.hello_answer, 'challenge')),
  presentation_of_a_proxy: bad('present', { ...req, kind: 'proxy' }),
  presentation_without_proof: bad('present', without(req, 'proof')),
  presentation_with_a_wrong_form_of_code: bad('present', { ...req, code: 'abcd-efgh-ijkl' }),
  presentation_with_a_capitalised_instance_id: bad('present', { ...req, instance_id: 'Peer-N' }),
  presentation_with_an_unknown_field: bad('present', { ...req, root_key_material: 'x' }),
  pending_in_a_state_that_does_not_exist: bad('pending', { ...pending, state: 'waiting' }),
  approval_with_another_action: bad('approval', { ...approval, action: 'approve' }),
  approval_without_administrator: bad('approval', without(approval, 'by')),
  approve_without_fingerprint: bad('approve_request', { join_id: pending.join_id }),
  approve_with_an_empty_fingerprint: bad('approve_request', { join_id: pending.join_id, fingerprint: '' }),
  pending_with_a_32_bit_fingerprint: bad('pending', { ...pending, fingerprint: 'ABCD-EF01' }),
  approval_without_fingerprint: bad('approval', without(approval, 'fingerprint')),
  approval_with_signer_as_text: bad('approval', { ...approval, signer: 'yes' }),
  report_without_signature: bad('vector_report', without(report, 'signature')),
  report_with_a_negative_count: bad('vector_report', { ...report, vector: { 'peer-a': -1 } }),
  package_with_a_private_key: bad('package', { ...pkg, body: { ...pkg.body, private_key: 'x' } }),
  package_not_sealed: bad('package', { ...pkg, sealed: false }),
  package_with_a_plain_address: bad('package', { ...pkg, body: { ...pkg.body, rendezvous: ['http://peer-a.example.org'] } }),
  package_with_three_addresses: bad('package', { ...pkg, body: { ...pkg.body, rendezvous: ['https://a.example.org', 'https://b.example.org', 'https://c.example.org'] } }),
  wipe_report_without_signature: bad('wipe_report', without(wipeReport, 'signature')),
  revocation_with_the_wipe_action: bad('revoke_confirmation', { by: 'admin-1', action: 'wipe_after_convergence' }),
  backup_not_sealed: bad('backup', { ...backup, sealed_with: 'none' }),
  backup_with_a_key: bad('backup', { ...backup, recovery_key: 'x' }),
  recovery_carrying_the_key: bad('recovery_request', { ...recoveryRequest, recovery_key: 'x' }),
  recovery_without_a_holder: bad('recovery_request', without(recoveryRequest, 'holder')),
  recovery_carrying_the_passphrase: bad('recovery_request', { ...recoveryRequest, passphrase: 'x' }),
  recovery_with_a_second_confirmation: bad('recovery_request', { ...recoveryRequest, confirmations: [{ by: 'holder-2' }] }),
  recovery_for_a_proxy: bad('recovery_request', { ...recoveryRequest, kind: 'proxy' }),
  backup_without_its_sealed_root: bad('backup', without(backup, 'sealed_root')),
  backup_with_the_root_in_the_clear: bad('backup', { ...backup, sealed_root: { ...backup.sealed_root, root_seed: 'x' } }),
  backup_without_device_authority: bad('backup', without(backup, 'device_authority')),
  set_with_a_dep_prefixed_id: bad('authority_set', { ...authoritySet, deployment_id: `dep_${authoritySet.deployment_id}` }),
  set_with_nine_members: bad('authority_set', { ...authoritySet, members: Array.from({ length: 9 }, (_, k) => ({ ...authoritySet.members[0], instance_id: `${k}`.padStart(32, '0') })) }),
  set_with_seventeen_revoked: bad('authority_set', { ...authoritySet, revoked: Array.from({ length: 17 }, (_, k) => `${k}`.padStart(32, 'a')) }),
  set_with_a_base64url_key: bad('authority_set', { ...authoritySet, members: [{ ...authoritySet.members[0], public_key: pub('ik:peer-a') }] }),
  set_at_epoch_zero: bad('authority_set', { ...authoritySet, authority_epoch: 0 }),
  rotation_from_epoch_zero: bad('rotation', { ...rotation, from_epoch: 0 }),
  rotation_with_an_unknown_field: bad('rotation', { ...rotation, root_seed: 'x' }),
  authority_with_nine_statements: bad('device_authority', { ...authority, statements: Array.from({ length: 9 }, () => authority.statements[0]) }),
  authority_with_a_set_that_is_not_json_text: bad('device_authority', { ...authority, authority_set: 'MECON-AUTHSET-v1' }),
  sealed_root_of_another_scheme: bad('sealed_root', { ...backup.sealed_root, scheme: 'plain' }),
  sealed_root_with_a_hex_key: bad('sealed_root', { ...backup.sealed_root, root_key: authoritySet.members[0].public_key }),
};
const ex = {
  note: 'Synthetic. One golden document of each kind the schemas describe, made by the reference in a small world, and documents the schemas must refuse. No key, signature or code here is real.',
  parameters: { code_ttl_s: PARAMS.code_ttl_s },
  golden,
  invalid,
};
emit('fixtures/examples.json', JSON.stringify(ex, null, 1) + '\n');
