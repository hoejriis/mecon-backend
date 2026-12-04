import { AMBIGUOUS_LABEL, describeAttempt, type LocalAttempt } from './attemptStatus';
import type { SendStatus } from '../api/types';
import { attempt } from '../test/m2';

const local = (over: Partial<LocalAttempt>): LocalAttempt => ({
  clientAttemptId: 'a',
  draftId: 'd',
  request: {} as LocalAttempt['request'],
  phase: 'accepted',
  attempt: null,
  error: null,
  supersededBy: null,
  createdAt: 0,
  ...over,
});
const server = (status: SendStatus, source: 'device' | 'unsupported' = 'device') =>
  local({ attempt: attempt(status, {}, source) });

describe('describeAttempt', () => {
  it('shows unknown as unknown, never as failed, and says it was not resent', () => {
    for (const a of [server('unknown'), local({ phase: 'ambiguous' })]) {
      const v = describeAttempt(a, 'contact');
      expect(v.label).toBe(AMBIGUOUS_LABEL);
      expect(v.label).toMatch(/unknown/i);
      expect(v.label).toMatch(/not resent/i);
      expect(`${v.label} ${v.detail}`).not.toMatch(/fail/i);
      expect(v.tone).toBe('unknown');
      expect(v.mayHaveTransmitted).toBe(true);
      expect(v.canSendAgain).toBe(true);
    }
  });

  it('failed is failed, and offers a send again that warns it may have been sent', () => {
    const v = describeAttempt(server('failed'), 'contact');
    expect(v.label).toBe('Failed');
    expect(v.tone).toBe('bad');
    expect(v.canSendAgain).toBe(true);
  });

  it('labels acked as delivered to device, never as read', () => {
    const v = describeAttempt(server('acked'), 'contact');
    expect(v.label).toBe('Delivered to device (acknowledged)');
    expect(v.label).not.toMatch(/read|seen/i);
    expect(v.terminal).toBe(true);
  });

  it('an acked that arrives for a channel anyway is shown as transmitted, not delivered', () => {
    const v = describeAttempt(server('acked'), 'channel');
    expect(v.label).toBe('Transmitted');
    expect(v.label).not.toMatch(/deliver|ack/i);
    expect(v.terminal).toBe(true);
  });

  it('transmitted on a channel is final and claims no delivery; on a DM it still awaits an ack', () => {
    expect(describeAttempt(server('transmitted'), 'channel')).toMatchObject({ terminal: true, label: 'Transmitted' });
    expect(describeAttempt(server('transmitted'), 'channel').detail).toMatch(/no delivery confirmation/);
    expect(describeAttempt(server('transmitted'), 'contact').terminal).toBe(false);
  });

  it('timed_out may still have been sent', () => {
    const v = describeAttempt(server('timed_out'), 'contact');
    expect(v.label).toMatch(/Timed out/);
    expect(v.label).toMatch(/may still have been sent/);
    expect(v.canSendAgain).toBe(true);
  });

  it('queued and duty_held are pending/held and offer nothing', () => {
    expect(describeAttempt(server('queued'), 'contact')).toMatchObject({ label: 'Queued', canSendAgain: false });
    expect(describeAttempt(server('duty_held'), 'contact').label).toMatch(/duty/);
    expect(describeAttempt(server('duty_held'), 'contact').canSendAgain).toBe(false);
  });

  it('source unsupported: unknown/timed_out are not given device semantics or a resend offer', () => {
    for (const s of ['unknown', 'timed_out'] as const) {
      const v = describeAttempt(server(s, 'unsupported'), 'contact');
      expect(v.label).toBe('Status not reported');
      expect(v.canSendAgain).toBe(false);
      expect(v.label).not.toMatch(/timed out|outcome unknown/i);
    }
    // failed from a legacy gateway: no claim that it may have transmitted
    expect(describeAttempt(server('failed', 'unsupported'), 'contact').mayHaveTransmitted).toBe(false);
  });

  it('a rejected request is "Not sent"; a 409 key conflict is an internal error with no resend', () => {
    const rej = local({
      phase: 'rejected',
      error: { status: 422, code: 'invalid', message: 'Too long', requestId: 'r', keyConflict: false },
    });
    expect(describeAttempt(rej, 'contact')).toMatchObject({ label: 'Not sent', detail: 'Too long', canSendAgain: true, mayHaveTransmitted: false });
    const conflict = local({
      phase: 'rejected',
      error: { status: 409, code: 'conflict', message: 'm', requestId: null, keyConflict: true },
    });
    expect(describeAttempt(conflict, 'contact')).toMatchObject({ label: 'Not sent — internal error', canSendAgain: false });
  });
});

describe('describeAttempt: sent via a repeater', () => {
  const origin = { id: 'rly_1', label: 'North repeater' };
  const relayed = (status: SendStatus, evidence: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const base = attempt(status);
    return local({
      attempt: { ...base, ...extra, status_evidence: { ...base.status_evidence, ...evidence } } as never,
    });
  };
  const fmt = (iso: string) => `FMT(${iso})`;

  it('a queued attempt says it is going via the repeater', () => {
    const v = describeAttempt(relayed('queued', { relay_origin: origin }), 'contact', fmt);
    expect(v.relayNote).toBe('Going via North repeater.');
  });

  it('a transmitted or acked attempt says it was sent via the repeater', () => {
    expect(describeAttempt(relayed('transmitted', { relay_origin: origin }), 'contact', fmt).relayNote).toBe('Sent via North repeater.');
    expect(describeAttempt(relayed('acked', { relay_origin: origin }), 'contact', fmt).relayNote).toBe('Sent via North repeater.');
  });

  it('a duty-held attempt waits for airtime on the repeater and shows when it gives up', () => {
    const v = describeAttempt(
      relayed('duty_held', { relay_origin: origin, detail: 'duty_cycle_hold: North repeater' }, { expires_at: '2030-01-15T11:00:00Z' }),
      'contact',
      fmt,
    );
    expect(v.detail).toBe('Waiting for airtime on North repeater. It gives up at FMT(2030-01-15T11:00:00Z).');
    expect(v.detail).not.toMatch(/duty_cycle_hold/);
    expect(v.relayNote).toBe('Going via North repeater.');
    expect(v.tone).toBe('warn');
  });

  it('a duty-held attempt without expires_at names no time', () => {
    const v = describeAttempt(relayed('duty_held', { relay_origin: origin, detail: 'duty_cycle_hold: North repeater' }), 'contact', fmt);
    expect(v.detail).toBe('Waiting for airtime on North repeater.');
  });

  it('relay_lost reads as a plain reason, never the raw token', () => {
    const v = describeAttempt(relayed('failed', { relay_origin: origin, detail: 'relay_lost: North repeater' }), 'contact', fmt);
    expect(v.detail).toBe('Not sent: North repeater could not send it before the attempt ran out (no airtime, or offline). Nothing was transmitted.');
    expect(v.detail).not.toMatch(/relay_lost/);
  });

  it('contact_not_held names the contact in plain words', () => {
    const v = describeAttempt(relayed('failed', { detail: 'contact_not_held: Bob' }), 'contact', fmt);
    expect(v.detail).toBe('Not sent: the device this identity uses does not have Bob as a contact. Nothing was transmitted.');
    expect(v.detail).not.toMatch(/contact_not_held/);
  });

  it('contact_not_held without a name still reads plainly', () => {
    const v = describeAttempt(relayed('failed', { detail: 'contact_not_held:' }), 'contact', fmt);
    expect(v.detail).toBe('Not sent: the device this identity uses does not have this contact as a contact. Nothing was transmitted.');
  });

  it('no_eligible_relay reads as a plain reason', () => {
    const v = describeAttempt(relayed('failed', { relay_origin: null, detail: 'no_eligible_relay: Alice' }), 'contact', fmt);
    expect(v.detail).toBe('Not sent: your own device could not send and no repeater of your fleet was online to send it. Nothing was transmitted.');
    expect(v.relayNote).toBeUndefined();
  });

  it('relay_no_longer_eligible reads as a plain reason', () => {
    const v = describeAttempt(relayed('failed', { relay_origin: origin, detail: 'relay_no_longer_eligible: North repeater' }), 'contact', fmt);
    expect(v.detail).toBe('Not sent: North repeater no longer belongs to your fleet, so it was not used. Nothing was transmitted.');
    expect(v.detail).not.toMatch(/relay_no_longer_eligible/);
  });

  it('the failure reason falls back to the label in the detail when relay_origin is null', () => {
    const v = describeAttempt(relayed('failed', { relay_origin: null, detail: 'relay_lost: South repeater' }), 'contact', fmt);
    expect(v.detail).toContain('South repeater');
  });

  it('a failed attempt with another detail keeps it as is', () => {
    const v = describeAttempt(relayed('failed', { detail: 'something else' }), 'contact', fmt);
    expect(v.detail).toBe('something else');
  });

  it('an older Backend (no relay_origin) is exactly as before', () => {
    const q = describeAttempt(server('queued'), 'contact', fmt);
    expect(q.relayNote).toBeUndefined();
    const held = describeAttempt(relayed('duty_held', { detail: 'duty_cycle_hold: Alice' }, { expires_at: '2030-01-15T11:00:00Z' }), 'contact', fmt);
    expect(held).toMatchObject({ label: 'Held for the duty-cycle limit', detail: 'duty_cycle_hold: Alice', tone: 'warn' });
    expect(held.relayNote).toBeUndefined();
    expect(describeAttempt(server('transmitted'), 'contact', fmt).relayNote).toBeUndefined();
  });
});
