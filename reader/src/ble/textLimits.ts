// No device code here: the main entry imports this to size a draft (see e2e/ble-prod.spec.ts).

/**
 * Text limits, in UTF-8 bytes (answered by the public firmware's owner on
 * mecon-backend Issue #5, 2026-11-18). A direct message over 160 bytes is
 * refused by the firmware. A channel message is cut SILENTLY at 160 bytes
 * including the "<sender name>: " prefix the firmware prepends, so the Reader
 * refuses any channel text that would not fit whole.
 */
const utf8 = new TextEncoder();

export const MAX_DM_TEXT_BYTES = 160;
export const MAX_CHANNEL_PAYLOAD_BYTES = 160;

/** Bytes left for channel text once the firmware prepends "<name>: ". */
export function channelTextBudget(senderName: string): number {
  return MAX_CHANNEL_PAYLOAD_BYTES - utf8.encode(`${senderName}: `).length;
}
