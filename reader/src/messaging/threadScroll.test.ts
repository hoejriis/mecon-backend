import { describe, expect, it } from 'vitest';
import { AT_BOTTOM_SLACK, isAtBottom, scrollAction, type ThreadShape } from './threadScroll';

const shape = (o: Partial<ThreadShape> = {}): ThreadShape => ({
  key: 'conv_a',
  ready: true,
  oldest: 'm1',
  newestHistory: 'm5',
  newestHistoryIsOwn: false,
  pending: 0,
  ...o,
});

describe('scrollAction', () => {
  it('decides nothing before the history has loaded', () => {
    expect(scrollAction(null, shape({ ready: false }), true)).toBe('none');
  });

  it('opens a conversation at its newest message', () => {
    expect(scrollAction(null, shape(), false)).toBe('bottom');
    expect(scrollAction(shape({ ready: false }), shape(), false)).toBe('bottom');
    expect(scrollAction(shape({ key: 'conv_b' }), shape(), false)).toBe('bottom');
  });

  it("follows someone else's new message only from the bottom", () => {
    expect(scrollAction(shape(), shape({ newestHistory: 'm6' }), true)).toBe('bottom');
    expect(scrollAction(shape(), shape({ newestHistory: 'm6' }), false)).toBe('announce');
  });

  it("always shows the reader's own new send", () => {
    expect(scrollAction(shape(), shape({ pending: 1 }), false)).toBe('bottom');
  });

  it("does not announce the reader's own message reaching history", () => {
    const before = shape({ pending: 1 });
    expect(scrollAction(before, shape({ newestHistory: 'm6', newestHistoryIsOwn: true }), false)).toBe('none');
    expect(scrollAction(before, shape({ newestHistory: 'm6', newestHistoryIsOwn: true }), true)).toBe('bottom');
  });

  it("keeps the reader's place when older messages load above", () => {
    expect(scrollAction(shape(), shape({ oldest: 'm0' }), false)).toBe('keep-place');
    expect(scrollAction(shape(), shape({ oldest: 'm0' }), true)).toBe('keep-place');
  });

  it("follows or announces someone else's message while an own send stays pending", () => {
    // A Bluetooth or USB send never reaches history: it is pending for the whole session.
    const before = shape({ pending: 1 });
    expect(scrollAction(before, shape({ pending: 1, newestHistory: 'm6' }), true)).toBe('bottom');
    expect(scrollAction(before, shape({ pending: 1, newestHistory: 'm6' }), false)).toBe('announce');
  });

  it('does nothing when nothing moved', () => {
    expect(scrollAction(shape(), shape(), false)).toBe('none');
    expect(scrollAction(shape(), shape(), true)).toBe('none');
  });
});

describe('isAtBottom', () => {
  it('counts a few pixels short of the end as the bottom', () => {
    expect(isAtBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isAtBottom({ scrollTop: 600 - AT_BOTTOM_SLACK, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isAtBottom({ scrollTop: 599 - AT_BOTTOM_SLACK, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
  });
});
