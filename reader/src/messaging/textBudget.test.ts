import { describe, expect, it } from 'vitest';
import type { SendBudget } from '../api/types';
import { budgetFor, budgetLine, utf8Bytes } from './textBudget';

const sb = (max: number): SendBudget =>
  ({ unit: 'bytes', encoding: 'utf-8', max_bytes: max, native_payload_bytes: max + 15, overhead: { sender_label_bytes: 7, scope_bytes: 4, framing_bytes: 4 } }) as SendBudget;
const ready = (max: number) => ({ status: 'ready' as const, budget: sb(max) });

describe('utf8Bytes', () => {
  it('counts bytes, not characters', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('æøå')).toBe(6);
    expect(utf8Bytes('€')).toBe(3);
    expect(utf8Bytes('😀')).toBe(4);
  });
});

describe('budgetFor', () => {
  it('takes the Backend path budget from send-options, and states none where it is not served', () => {
    expect(budgetFor({ path: 'backend', targetKind: 'channel', options: ready(85), deviceName: undefined })).toEqual({ known: true, maxBytes: 85 });
    expect(budgetFor({ path: 'backend', targetKind: 'channel', options: { status: 'not_served' }, deviceName: 'Synth' }).known).toBe(false);
    expect(budgetFor({ path: 'backend', targetKind: 'contact', options: { status: 'loading' }, deviceName: undefined }).known).toBe(false);
    expect(budgetFor({ path: 'backend', targetKind: 'contact', options: { status: 'error' }, deviceName: undefined }).known).toBe(false);
    expect(budgetFor({ path: 'backend', targetKind: 'contact', options: { status: 'ready', budget: null }, deviceName: undefined }).known).toBe(false);
  });

  it("uses the firmware's limits on a device path, never the Backend's", () => {
    expect(budgetFor({ path: 'ble', targetKind: 'contact', options: ready(85), deviceName: undefined })).toEqual({ known: true, maxBytes: 160 });
    // 160 less "Synth: " (7 bytes).
    expect(budgetFor({ path: 'usb', targetKind: 'channel', options: ready(85), deviceName: 'Synth' })).toEqual({ known: true, maxBytes: 153 });
    expect(budgetFor({ path: 'ble', targetKind: 'channel', options: ready(85), deviceName: undefined }).known).toBe(false);
  });

  it('knows no budget before a path is chosen', () => {
    expect(budgetFor({ path: null, targetKind: 'contact', options: ready(85), deviceName: 'Synth' }).known).toBe(false);
  });
});

describe('budgetLine', () => {
  it('counts down to zero, and is over by even one byte', () => {
    expect(budgetLine({ known: true, maxBytes: 10 }, 4)).toEqual({ text: '6 of 10 bytes left', over: false });
    expect(budgetLine({ known: true, maxBytes: 10 }, 10)).toEqual({ text: '0 of 10 bytes left', over: false });
    const one = budgetLine({ known: true, maxBytes: 10 }, 11);
    expect(one.over).toBe(true);
    expect(one.text).toMatch(/^1 byte too long \(10 at most\)\. .*never cut or split/);
    expect(budgetLine({ known: true, maxBytes: 10 }, 13).text).toMatch(/^3 bytes too long/);
  });

  it('says unknown, and never refuses, without a budget', () => {
    expect(budgetLine({ known: false, reason: 'this Backend does not state one' }, 9999)).toEqual({
      text: 'Budget unknown: this Backend does not state one.',
      over: false,
    });
  });
});
