/**
 * How much text one send can carry, counted in UTF-8 bytes as the native packet counts it.
 *
 * The budget depends on the path. Through the Backend it is the one `GET /send-options` states
 * for this identity, target and scope (a Backend that does not serve it states none, and the
 * Reader does not guess one). Through a connected device it is the firmware's own limit: 160
 * bytes for a direct message, and for a channel 160 bytes less the "<own name>: " the firmware
 * prepends, which needs the device's own name. Text over a known budget is never cut or split:
 * the send is refused before it is made, and the draft is kept.
 */
import type { SendBudget } from '../api/types';
import { MAX_DM_TEXT_BYTES, channelTextBudget } from '../ble/textLimits';

const utf8 = new TextEncoder();

export function utf8Bytes(text: string): number {
  return utf8.encode(text).length;
}

export type TextBudget = { known: true; maxBytes: number } | { known: false; reason: string };

/** What `GET /send-options` gave for the chosen identity and target. */
export type SendOptionsBudget =
  | { status: 'not_served' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; budget: SendBudget | null };

export function budgetFor(i: {
  path: 'backend' | 'ble' | 'usb' | null;
  targetKind: 'contact' | 'channel';
  options: SendOptionsBudget;
  /** The connected device's own name, for a channel send through it; undefined when not read. */
  deviceName: string | undefined;
}): TextBudget {
  if (i.path === null) return { known: false, reason: 'no path is chosen' };
  if (i.path === 'backend') {
    const o = i.options;
    if (o.status === 'not_served') return { known: false, reason: 'this Backend does not state one' };
    if (o.status === 'loading') return { known: false, reason: 'asking the Backend' };
    if (o.status === 'error') return { known: false, reason: 'the Backend could not be asked' };
    if (!o.budget) return { known: false, reason: 'this identity cannot send' };
    return { known: true, maxBytes: o.budget.max_bytes };
  }
  if (i.targetKind === 'contact') return { known: true, maxBytes: MAX_DM_TEXT_BYTES };
  if (i.deviceName === undefined) return { known: false, reason: "the device's own name is not read yet" };
  return { known: true, maxBytes: Math.max(0, channelTextBudget(i.deviceName)) };
}

export interface BudgetLine {
  text: string;
  /** The text does not fit a known budget: the send is refused. */
  over: boolean;
}

export function budgetLine(b: TextBudget, usedBytes: number): BudgetLine {
  if (!b.known) return { text: `Budget unknown: ${b.reason}.`, over: false };
  const left = b.maxBytes - usedBytes;
  if (left >= 0) return { text: `${left} of ${b.maxBytes} bytes left`, over: false };
  return {
    text: `${-left} ${-left === 1 ? 'byte' : 'bytes'} too long (${b.maxBytes} at most). Shorten it to send: it is never cut or split.`,
    over: true,
  };
}
