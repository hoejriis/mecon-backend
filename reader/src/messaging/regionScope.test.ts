import { describe, expect, it } from 'vitest';
import type { RegionScope } from '../api/types';
import { byBreadth, scopeChoice } from './regionScope';

const local: RegionScope = { id: 'scp_local', label: 'Local', breadth: 0, default: false, wider_than_default: false };
const regional: RegionScope = { id: 'scp_regional', label: 'Regional', breadth: 1, default: true, wider_than_default: false };
const wide: RegionScope = { id: 'scp_wide', label: 'Wide', breadth: 2, default: false, wider_than_default: true };

describe('scopeChoice', () => {
  it('starts at the default, which may be wider than the narrowest', () => {
    expect(scopeChoice([wide, local, regional], null)).toEqual({ chosen: regional, fallback: regional, needsConfirm: false, pickGone: false });
  });

  it("takes the user's pick, and asks to confirm only a scope wider than the default", () => {
    expect(scopeChoice([local, regional, wide], 'scp_local').needsConfirm).toBe(false);
    expect(scopeChoice([local, regional, wide], 'scp_wide')).toEqual({ chosen: wide, fallback: regional, needsConfirm: true, pickGone: false });
  });

  it('never puts the default (or anything else) in place of a pick that is no longer offered', () => {
    // A narrower pick that vanished must not become the wider default without the user choosing it.
    expect(scopeChoice([regional, wide], 'scp_local')).toEqual({ chosen: null, fallback: regional, needsConfirm: false, pickGone: true });
    expect(scopeChoice([], 'scp_local')).toEqual({ chosen: null, fallback: null, needsConfirm: false, pickGone: true });
  });

  it('has no scope when none is offered', () => {
    expect(scopeChoice([], null)).toEqual({ chosen: null, fallback: null, needsConfirm: false, pickGone: false });
  });
});

describe('byBreadth', () => {
  it('orders narrowest first without changing the list it is given', () => {
    const list = [wide, local, regional];
    expect(byBreadth(list).map((s) => s.id)).toEqual(['scp_local', 'scp_regional', 'scp_wide']);
    expect(list[0]).toBe(wide);
  });
});
