import { describe, expect, it } from 'vitest';
import type { Identity } from '../api/types';
import { chooseSender, offeredSenders } from './sender';

const id = (o: Partial<Identity> & { id: string }): Identity =>
  ({ display_name: o.id, public_key_prefix: 'a1b2c3', device_id: 'dev_1', can_send: true, ...o }) as Identity;

describe('offeredSenders', () => {
  const own = id({ id: 'own', send_authorization: 'authorized' });
  const delegate = id({ id: 'delegate', can_send: false, send_authorization: 'receive_only' });
  const absent = id({ id: 'absent', can_send: false, device_id: null, send_authorization: 'device_absent' });
  const legacy = id({ id: 'legacy', can_send: false });

  it('offers only identities the Backend lets send while Backend sending is available', () => {
    expect(offeredSenders([own, delegate, absent, legacy], true).map((i) => i.id)).toEqual(['own']);
  });

  it('never offers a receive-only identity, even for a local path', () => {
    expect(offeredSenders([own, delegate, absent, legacy], false).map((i) => i.id)).toEqual(['own', 'absent', 'legacy']);
  });
});

describe('chooseSender', () => {
  const a = id({ id: 'a', primary: false });
  const b = id({ id: 'b', primary: true });
  const c = id({ id: 'c', primary: false });
  const base = { offered: [a, b, c], all: [a, b, c], picked: null, ownedByDevice: undefined, conversationIdentityId: null };

  it("starts with the Backend's primary", () => {
    expect(chooseSender(base)?.id).toBe('b');
  });

  it("prefers the user's pick, then the device's own identity, then the conversation's identity", () => {
    expect(chooseSender({ ...base, picked: 'c', ownedByDevice: a, conversationIdentityId: 'a' })?.id).toBe('c');
    expect(chooseSender({ ...base, ownedByDevice: c, conversationIdentityId: 'a' })?.id).toBe('c');
    expect(chooseSender({ ...base, conversationIdentityId: 'c' })?.id).toBe('c');
  });

  it('never takes the device\'s own identity when it is not offered', () => {
    const delegate = id({ id: 'delegate', primary: false, can_send: false, send_authorization: 'receive_only' });
    const all = [a, b, c, delegate];
    expect(chooseSender({ ...base, all, ownedByDevice: delegate })?.id).toBe('b');
    expect(chooseSender({ ...base, all, ownedByDevice: delegate, conversationIdentityId: 'c' })?.id).toBe('c');
  });

  it('ignores a pick or a conversation identity that is not offered', () => {
    expect(chooseSender({ ...base, picked: 'gone', conversationIdentityId: 'delegate' })?.id).toBe('b');
  });

  it('leaves the choice to the user when the Backend serves the extensions and marks no primary', () => {
    const noPrimary = [id({ id: 'a', primary: false }), id({ id: 'c', primary: false })];
    expect(chooseSender({ ...base, offered: noPrimary, all: noPrimary })).toBeNull();
  });

  it('keeps the first offered identity on a Backend without the extensions', () => {
    const legacy = [id({ id: 'x' }), id({ id: 'y' })];
    expect(chooseSender({ ...base, offered: legacy, all: legacy })?.id).toBe('x');
  });

  it('never makes a receive-only primary the sender', () => {
    // offeredSenders leaves it out; a primary is never receive-only, but the rule does not rest on that.
    const all = [id({ id: 'p', primary: true, can_send: false, send_authorization: 'receive_only' }), id({ id: 'q', primary: false })];
    expect(chooseSender({ ...base, offered: offeredSenders(all, true), all })).toBeNull();
  });
});
