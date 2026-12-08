import { describe, expect, it } from 'vitest';
import type { Contact } from '../api/types';
import { shownContacts } from './contactList';

const c = (id: string, over: Partial<Contact> = {}): Contact => ({
  id,
  display_name: id,
  public_key_prefix: id,
  last_heard_at: null,
  revision: 0,
  ...over,
});
const ids = (l: Contact[]) => l.map((x) => x.id);

describe('shownContacts', () => {
  it('orders favourites, then labelled, then the rest, keeping the Backend order within each', () => {
    const loaded = [c('a'), c('b', { label: 'B' }), c('c', { favourite: true }), c('d'), c('e', { favourite: true, label: 'E' })];
    expect(ids(shownContacts(loaded, {}, {}))).toEqual(['c', 'e', 'b', 'a', 'd']);
  });

  it('lists a session contact beyond the loaded pages ahead of the rest, and drops it into the page copy once loaded', () => {
    const mine = { z: c('z') };
    expect(ids(shownContacts([c('a'), c('b')], mine, {}))).toEqual(['z', 'a', 'b']);
    const loadedNow = [c('a'), c('z', { revision: 1 }), c('b')];
    expect(ids(shownContacts(loadedNow, mine, {}))).toEqual(['a', 'z', 'b']);
  });

  it('uses a saved answer only when it is newer than the loaded copy, and sorts by it', () => {
    const loaded = [c('a', { revision: 2 }), c('b', { revision: 2 })];
    const saved = { b: c('b', { revision: 3, favourite: true }), a: c('a', { revision: 1, favourite: true }) };
    const out = shownContacts(loaded, {}, saved);
    expect(ids(out)).toEqual(['b', 'a']);
    expect(out[1]!.favourite).toBeUndefined();
  });

  it('a favourited session contact keeps working through the saved answer', () => {
    const out = shownContacts([c('a')], { z: c('z') }, { z: c('z', { revision: 1, favourite: true }) });
    expect(ids(out)).toEqual(['z', 'a']);
    expect(out[0]!.favourite).toBe(true);
  });
});
