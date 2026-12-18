import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthContext';
import { openIdbStore } from '../offline/idbStore';
import type { AttemptLedger } from './attempts';
import type { EventCursor } from './cursors';
import type { HandoffDraft } from './handoff';
import { type CatalogueEndpoint } from './catalogue';
import { enrolEndpoints, enrolFromBootstrap } from './enrol';
import { primeOrigins } from './priming';
import { DiscoveryRuntime, type RuntimeState } from './runtime';
import type { AcceptResult } from './catalogueStore';

/** The database of the discovery records: the catalogue (public), the attempt ledger and the event cursors. Never message text. */
export const DISCOVERY_DB = 'mecon-reader-discovery';

export interface DiscoveryValue {
  /** `off`: nothing to run (no verified catalogue, or a frame). `loading`: not read yet. */
  status: 'off' | 'loading' | 'active';
  cursor: EventCursor | null;
  binding: { instanceId: string; current: () => string | null } | null;
  ledger: AttemptLedger | null;
  /** Registers where the handoff reads the drafts from; returns the unregister function. */
  registerDraftSource(fn: () => HandoffDraft[]): () => void;
  runtime: DiscoveryRuntime | null;
  /** First catalogue from an invitation; primes each other cloud and proxy origin if accepted. */
  enrol(doc: unknown, invitedDeployment: string, fromOrigin?: string): Promise<{ result: AcceptResult; primed: string[] }>;
}

const noopUnregister = () => () => undefined;
const OFF: DiscoveryValue = {
  status: 'off',
  cursor: null,
  binding: null,
  ledger: null,
  registerDraftSource: noopUnregister,
  runtime: null,
  enrol: async () => ({ result: { ok: false, reason: 'malformed' }, primed: [] }),
};

export const DiscoveryContext = createContext<DiscoveryValue>(OFF);
const Ctx = DiscoveryContext;

export function useDiscovery(): DiscoveryValue {
  return useContext(Ctx);
}

const none = () => () => undefined;
const emptyState: RuntimeState = { notice: null, importedDrafts: [] };

/** The runtime's notice and handed-over drafts; empty without a runtime. */
export function useDiscoveryState(): RuntimeState {
  const { runtime } = useDiscovery();
  return useSyncExternalStore(runtime ? runtime.subscribe : none, runtime ? runtime.getState : () => emptyState, () => emptyState);
}

async function dbExists(name: string): Promise<boolean> {
  const idb = indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> };
  // Without the listing, a deployment that never enrolled gets an empty database, which holds nothing.
  if (typeof idb.databases !== 'function') return true;
  try {
    return (await idb.databases()).some((x) => x.name === name);
  } catch {
    return true;
  }
}

/**
 * Starts discovery for a window that holds a verified catalogue listing its own origin. Without one nothing is
 * opened, probed or changed: today's single-origin deployments behave exactly as before. A frame (the hidden one
 * that primes an origin) runs nothing either.
 */
export function DiscoveryProvider({ children }: { children: ReactNode }) {
  const { status: auth, session } = useAuth();
  const [value, setValue] = useState<DiscoveryValue>({ ...OFF, status: typeof indexedDB === 'undefined' || window.top !== window.self ? 'off' : 'loading' });
  const sessionRef = useRef(false);
  useEffect(() => {
    sessionRef.current = !!session;
  }, [session]);
  const runtimeRef = useRef<DiscoveryRuntime | null>(null);

  useEffect(() => {
    if (typeof indexedDB === 'undefined' || window.top !== window.self) return;
    let cancelled = false;
    void (async () => {
      let rt: DiscoveryRuntime | null = null;
      try {
        if (await dbExists(DISCOVERY_DB)) {
          const kv = await openIdbStore(DISCOVERY_DB);
          rt = await DiscoveryRuntime.create({
            kv,
            nowS: () => Math.floor(Date.now() / 1000),
            nowMs: () => performance.now(),
            ownOrigin: window.location.origin,
            fetch: (url, init) => fetch(url, init),
            hasSession: () => sessionRef.current,
            transport: {
              listen: (fn) => {
                const h = (e: MessageEvent) => fn({ origin: e.origin, source: e.source, data: e.data });
                window.addEventListener('message', h);
                return () => window.removeEventListener('message', h);
              },
              setTimeout: (fn, ms) => window.setTimeout(fn, ms),
              clearTimeout: (t) => window.clearTimeout(t as number),
              open: (url) => window.open(url, '_blank'),
            },
            receive: {
              listen: (fn) => {
                const h = (e: MessageEvent) => fn({ origin: e.origin, source: e.source, data: e.data });
                window.addEventListener('message', h);
                return () => window.removeEventListener('message', h);
              },
              setTimeout: (fn, ms) => window.setTimeout(fn, ms),
              clearTimeout: (t) => window.clearTimeout(t as number),
              opener: window.opener as { postMessage(m: unknown, o: string): void } | null,
              ownOrigin: window.location.origin,
              hash: window.location.hash,
              clearFragment: () => window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search),
            },
          });
        }
      } catch {
        rt = null;
      }
      if (cancelled) return;
      runtimeRef.current = rt;
      setValue(rt ? makeValue(rt) : { ...OFF, enrol: enrolWith() });
    })();
    return () => {
      cancelled = true;
      runtimeRef.current?.stop();
      runtimeRef.current = null;
    };
  }, []);

  // The monitor probes once the session read has settled, so the first choice knows whether this origin has a session.
  const rt = value.runtime;
  const settled = auth !== 'loading';
  useEffect(() => {
    if (!rt || !settled) return;
    rt.start();
    const online = () => void rt.monitor.networkChanged();
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('online', online);
      rt.stop();
    };
  }, [rt, settled]);

  // Signing out ends the user's cursors.
  const was = useRef(auth);
  useEffect(() => {
    if (was.current === 'signedIn' && auth === 'signedOut') void rt?.signedOut();
    was.current = auth;
  }, [auth, rt]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Takes effect when the Reader next starts: the runtime of this page is made once, from what was held at start. */
export function enrolWith(): DiscoveryValue['enrol'] {
  return async (doc, invitedDeployment, fromOrigin) => {
    const store = await openIdbStore(DISCOVERY_DB);
    return enrolEndpoints({
      kv: store,
      nowS: () => Math.floor(Date.now() / 1000),
      doc,
      invitedDeployment,
      fromOrigin,
      ownOrigin: window.location.origin,
      prime: (eps: readonly CatalogueEndpoint[], own: string) => primeOrigins({ document, setTimeout: (fn, ms) => window.setTimeout(fn, ms) }, eps, own),
    });
  };
}

/** Enrolment from an invitation: the page's own origin is `window.location.origin`; the bootstrap origin is where the catalogue is read from. */
export function enrolFromBootstrapWith() {
  return async (bootstrapOrigin: string, invitedDeployment: string, inviteToken?: string | null) => {
    const store = await openIdbStore(DISCOVERY_DB);
    return enrolFromBootstrap({
      kv: store,
      nowS: () => Math.floor(Date.now() / 1000),
      fetch: (input, init) => window.fetch(input, init),
      bootstrapOrigin,
      inviteToken,
      invitedDeployment,
      ownOrigin: window.location.origin,
      prime: (eps: readonly CatalogueEndpoint[], own: string) => primeOrigins({ document, setTimeout: (fn, ms) => window.setTimeout(fn, ms) }, eps, own),
    });
  };
}

function makeValue(rt: DiscoveryRuntime): DiscoveryValue {
  return {
    status: 'active',
    cursor: rt.cursor,
    binding: rt.binding,
    ledger: rt.ledger,
    registerDraftSource: (fn) => rt.setDraftSource(fn),
    runtime: rt,
    enrol: enrolWith(),
  };
}
