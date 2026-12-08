import type { Contact } from '../api/types';

/** The newer of two copies of one contact, by the caller's revision; the first wins a tie. */
const newer = (a: Contact, b: Contact) => ((b.revision ?? 0) > (a.revision ?? 0) ? b : a);

/**
 * The contacts to show. `loaded` are the pages the Reader read (cut at its page cap), `mine` the contacts the user
 * added or changed in this session, `saved` the answers of PATCH. A contact in `mine` that no loaded page carries is
 * listed ahead of the loaded ones; once a page carries it, the page's copy is used (unless the session's is newer).
 * Then favourites come first, then labelled contacts, then the rest, each group in the order above (a stable sort).
 */
export function shownContacts(
  loaded: Contact[],
  mine: Record<string, Contact>,
  saved: Record<string, Contact>,
): Contact[] {
  const ids = new Set(loaded.map((c) => c.id));
  const extra = Object.values(mine).filter((c) => !ids.has(c.id));
  const base = [...extra, ...loaded].map((c) => {
    const s = saved[c.id];
    return s ? newer(c, s) : c;
  });
  const rank = (c: Contact) => (c.favourite ? 0 : c.label ? 1 : 2);
  return base
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map((x) => x.c);
}
