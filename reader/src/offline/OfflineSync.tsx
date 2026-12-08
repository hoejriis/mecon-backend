import { useEffect, useRef } from 'react';
import type { Message, Target } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { useMessaging, targetKey } from '../messaging/MessagingContext';
import type { DraftRecord } from './cache';
import { useOffline } from './OfflineContext';
import { reconcile } from './reconcile';

/**
 * Online and unlocked: mirrors what the Backend returned into the encrypted
 * cache (conversations, loaded messages, drafts, send attempts), and reconciles
 * on each snapshot. Renders nothing. It never sends and never reads the lease.
 * Locked: does nothing, so no private content is written anywhere.
 */
export function OfflineSync() {
  const off = useOffline();
  const { session } = useAuth();
  const m = useMessaging();
  const cache = off.unlockedUserId && off.unlockedUserId === session?.user.id ? off.cache : null;
  const restored = useRef<string | null>(null);

  const convs = m.conversations;
  const idents = m.identities;
  const channels = m.channels;

  // A short signature, so the effect runs when something changed rather than on every render.
  const sig =
    convs.items.map((c) => `${c.id}:${c.last_activity_at}:${c.unread_count}:${m.messagesFor(c.id).items.length}:${m.messagesFor(c.id).items[0]?.message_id ?? ''}`).join('|') +
    `#${idents.items.length}#${channels.items.length}#${m.contacts.items.length}`;

  useEffect(() => {
    if (!cache || convs.status !== 'ready' || idents.status !== 'ready') return;
    const messages: Record<string, Message[]> = {};
    for (const c of convs.items) {
      const p = m.messagesFor(c.id);
      if (p.status === 'ready') messages[c.id] = p.items;
    }
    const h = setTimeout(() => {
      void reconcile(cache, {
        identities: idents.items,
        conversations: convs.items,
        channels: channels.status === 'ready' ? channels.items : undefined,
        contacts: m.contacts.status === 'ready' ? m.contacts.items : undefined,
        messages,
      })
        .then(() => cache.checkPressure())
        .catch(() => undefined);
    }, 300);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, sig, convs.status, idents.status, channels.status, m.contacts.status]);

  // Drafts and send attempts: write through; restore saved drafts and attempts once per unlock.
  const targets: Target[] = convs.items.map((c) => c.target);
  const dsig = targets
    .map((t) => `${targetKey(t)}=${m.draftText(t).length}/${m.draftIdFor(t) ?? ''}/${m.attemptsFor(t).map((a) => `${a.clientAttemptId}${a.phase}${a.attempt?.status ?? ''}${a.supersededBy ?? ''}${a.path ?? ''}${a.local ? `${+a.local.deviceAccepted}${+a.local.dmAck}${+a.local.ackTimedOut}${+a.local.unknown}${+a.local.notSent}` : ''}`).join(',')}`)
    .join('|');
  // The draft id last written per target, so a consumed or replaced draft's record is removed.
  const savedDraftIds = useRef(new Map<string, string>());
  // Write-through runs are serialised: a run starts only after the previous one has finished, so a
  // write still in flight from an older state can never land after a newer run's delete of the
  // same draft and re-create a consumed draft's record.
  const syncChain = useRef<Promise<void>>(Promise.resolve());
  // At most one run waits behind the one in progress. It reads the draft state live when it starts, so
  // coalescing later changes into it loses nothing, and a cache operation that never settles (a hung
  // IndexedDB transaction) leaves one waiting run, not one per keystroke.
  const queued = useRef(false);
  // A waiting run reads these when it starts, so it writes the newest cache, targets and drafts. They are
  // updated in an effect declared before the write-through effect, so each commit refreshes them first.
  const cacheRef = useRef(cache);
  const targetsRef = useRef(targets);
  const mRef = useRef(m);
  useEffect(() => {
    cacheRef.current = cache;
    targetsRef.current = targets;
    mRef.current = m;
  });

  useEffect(() => {
    if (!cache) {
      restored.current = null;
      savedDraftIds.current.clear();
      return;
    }
    if (!m.messaging) return; // nothing to restore into yet; retried when messaging is available
    if (queued.current) return; // the waiting run will write the latest state when it starts
    queued.current = true;
    const queuedFor = cache;
    const prior = syncChain.current;
    const run = (async () => {
      // Never abandon the previous run (a later delete could then race its save); say so if it hangs.
      let settled = false;
      const warn = setTimeout(() => {
        if (!settled) console.warn('[reader] draft cache write waiting: the previous cache operation has not finished after 5 s');
      }, 5000);
      try {
        await prior;
      } finally {
        settled = true;
        clearTimeout(warn);
        queued.current = false;
      }
      // Issue 340: write to the newest cache, not the one this run was queued for. A cache that changed while
      // this run waited had its own effect return early (this run was queued), so returning here too would
      // leave the new cache without the current drafts and attempts until something else changed.
      // Only for the same user, though: the drafts and attempts in memory are the queuing user's, and must never
      // be written into another user's cache. On a user change the run is dropped (sign-out unmounts the Shell,
      // so the next user starts from fresh state and its own changes write its cache).
      const forUser = queuedFor.userId;
      const cache = cacheRef.current;
      if (!cache || cache.userId !== forUser) return; // signed out, locked, or another user meanwhile
      const m = mRef.current;
      const targets = targetsRef.current;
      if (restored.current !== cache.userId) {
        restored.current = cache.userId;
        // Newest draft per target wins; it keeps its original draft id.
        const newest = new Map<string, DraftRecord>();
        for (const d of await cache.listDrafts()) {
          const k = targetKey(d.target);
          if (!newest.has(k) || newest.get(k)!.updatedAt < d.updatedAt) newest.set(k, d);
        }
        // Attempts first, so a draft's conversation shows them as soon as it opens. Read-only: never sends.
        m.rehydrate(await cache.listAttempts());
        for (const d of newest.values()) m.restoreDraft(d.target, d.draftId, d.text);
      }
      for (const t of targets) {
        const k = targetKey(t);
        const text = m.draftText(t);
        const id = m.draftIdFor(t);
        const prev = savedDraftIds.current.get(k);
        if (prev && prev !== id) {
          await cache.deleteDraft(prev);
          savedDraftIds.current.delete(k);
        }
        if (id) {
          await cache.saveDraft({ draftId: id, target: t, identityId: null, text, updatedAt: Date.now() });
          if (text.trim() !== '') savedDraftIds.current.set(k, id);
        }
        for (const a of m.attemptsFor(t)) await cache.saveAttempt(a);
      }
    })().catch(() => undefined);
    syncChain.current = run;
  }, [cache, dsig, m.messaging]);

  return null;
}
