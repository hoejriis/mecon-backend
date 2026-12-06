/**
 * Where a conversation's thread scrolls after it renders new content.
 *
 * The thread is a list read bottom-up: it opens at the newest message, follows new
 * messages only while the reader is already at the bottom, and keeps the reader's
 * place when older messages load above. A message that arrives while the reader is
 * scrolled up is never scrolled into view under them: it is announced instead.
 */

/** What the thread shows, reduced to what the scroll decision needs. */
export interface ThreadShape {
  /** The conversation (or channel) the thread belongs to. */
  key: string;
  /** Whether the history has loaded; nothing is decided before it has. */
  ready: boolean;
  /** Key of the oldest rendered item, or null when the thread is empty. */
  oldest: string | null;
  /**
   * The newest message in the history, or null. Tracked apart from the pending sends below it: a
   * send over Bluetooth or USB never reaches history and stays pending for the session, and a new
   * message from someone else must still be followed or announced while it does.
   */
  newestHistory: string | null;
  /** Whether that newest history message is this reader's own send. */
  newestHistoryIsOwn: boolean;
  /** How many of this reader's sends are shown but not yet in history. */
  pending: number;
}

export type ScrollAction =
  /** Scroll to the newest message. */
  | 'bottom'
  /** Older messages were added above: keep what the reader is looking at in place. */
  | 'keep-place'
  /** Someone else's message arrived while the reader is scrolled up: offer a jump. */
  | 'announce'
  | 'none';

export function scrollAction(prev: ThreadShape | null, next: ThreadShape, atBottom: boolean): ScrollAction {
  if (!next.ready) return 'none';
  // First render of this conversation's history: open at the newest message.
  if (!prev || prev.key !== next.key || !prev.ready) return 'bottom';
  // A new send of the reader's own: show it, wherever they were.
  if (next.pending > prev.pending) return 'bottom';
  // A new message in the history, whatever is pending below it. If older messages arrived in the
  // same render, this wins and their place is not kept: rare enough to leave.
  if (next.newestHistory !== prev.newestHistory && next.newestHistory !== null) {
    if (atBottom) return 'bottom';
    // The reader's own message reaching history is not news to them.
    return next.newestHistoryIsOwn ? 'none' : 'announce';
  }
  if (next.oldest !== prev.oldest && next.oldest !== null) return 'keep-place';
  return 'none';
}

/** Distance from the bottom, in CSS pixels, that still counts as "at the bottom". */
export const AT_BOTTOM_SLACK = 24;

export function isAtBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_SLACK;
}
