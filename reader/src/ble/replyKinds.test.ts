import { describe, expect, it } from 'vitest';
import * as protocol from './protocol';
import { CMD, decodeFrame, type Frame } from './protocol';
import { MockCompanion } from './mockCompanion';
import { SYNTHETIC_KEYS } from './fixtures/frames';

/**
 * The adapter gives contact frames (CONTACTS_START, CONTACT, END_OF_CONTACTS) to the running contact
 * stream by frame kind, never to the request in flight. So no command except GET_CONTACTS may be answered
 * with one: its reply would be swallowed by the stream and the request would time out. This test lists
 * every command the Reader can encode and the reply kinds it expects, and fails when a command is added
 * without an entry or with a contact-kind reply.
 */
type Kind = Frame['kind'];
const CONTACT_KINDS: Kind[] = ['contactsStart', 'contact', 'endOfContacts'];

/** Reply kinds each command may be answered with (the device's own answers; a push is never a reply). */
const REPLY_KINDS: Record<keyof typeof CMD, Kind[]> = {
  APP_START: ['selfInfo', 'error'],
  SEND_TXT_MSG: ['sent', 'error'],
  SEND_CHANNEL_TXT_MSG: ['ok', 'sent', 'error'],
  GET_CONTACTS: ['contactsStart', 'contact', 'endOfContacts', 'error'],
  SYNC_NEXT_MESSAGE: ['directMessage', 'channelMessage', 'noMoreMessages', 'error'],
  DEVICE_QUERY: ['deviceInfo', 'error'],
};

/** Sample arguments for every encoder that needs some; a new encoder without an entry here fails the test. */
const SAMPLE_ARGS: Record<string, unknown[]> = {
  encodeAppStart: [],
  encodeDeviceQuery: [],
  encodeGetContacts: [],
  encodeSyncNextMessage: [],
  encodeSendDirect: [SYNTHETIC_KEYS.alice, 'hi', 1700000000],
  encodeSendChannel: [0, 'hi', 1700000000, 'Reader'],
};

const encoders = Object.entries(protocol).filter(([name, fn]) => name.startsWith('encode') && typeof fn === 'function') as Array<[string, (...a: unknown[]) => Uint8Array]>;
const cmdName = (code: number): keyof typeof CMD | undefined => (Object.keys(CMD) as Array<keyof typeof CMD>).find((k) => CMD[k] === code);

describe('reply kinds: no command but GET_CONTACTS is answered with a contact frame', () => {
  it('finds the protocol encoders', () => {
    expect(encoders.map(([n]) => n).sort()).toEqual(Object.keys(SAMPLE_ARGS).sort());
  });

  it.each(encoders)('%s encodes a known command whose expected replies are not contact frames (unless it is GET_CONTACTS)', (name, fn) => {
    const sample = SAMPLE_ARGS[name];
    expect(sample, `${name} has no sample arguments here`).toBeDefined();
    const code = fn(...sample!)[0]!;
    const cmd = cmdName(code);
    expect(cmd, `${name} sends command ${code}, which is not in CMD`).toBeDefined();
    if (cmd === 'GET_CONTACTS') return;
    expect(REPLY_KINDS[cmd!].filter((k) => CONTACT_KINDS.includes(k))).toEqual([]);
  });

  it('the simulated device never answers another command with a contact frame', async () => {
    for (const [name, fn] of encoders) {
      const cmd = cmdName(fn(...SAMPLE_ARGS[name]!)[0]!)!;
      if (cmd === 'GET_CONTACTS') continue;
      const peer = new MockCompanion({ contacts: [{ key: SYNTHETIC_KEYS.alice, name: 'Alice' }] });
      const kinds: Kind[] = [];
      peer.linkUp();
      peer.onNotify((b) => kinds.push(decodeFrame(b).kind));
      peer.receive(fn(...SAMPLE_ARGS[name]!));
      await Promise.resolve();
      expect(kinds.filter((k) => CONTACT_KINDS.includes(k)), name).toEqual([]);
    }
  });
});
