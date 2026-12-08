import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import {
  AdminNotServedError,
  type AdminApiClient,
  type AdminBrokerStatus,
  type AdminFederationStatus,
  type AdminNodeList,
  type AdminProxyStatus,
} from '../api/adminApi';
import { mapBounded } from './inventory';

/** The Infrastructure reads run at most this many at a time. */
export const INFRA_READ_CONCURRENCY = 2;

/** How one read of the Admin API stands. A refusal, a failure and "not served" are three different things. */
export type Load<T> =
  | { kind: 'idle' }
  | { kind: 'loading'; before: T | null }
  /** `stale` is set when a later read failed: the value is from the read before, and the message says why. */
  | { kind: 'ready'; value: T; stale: string | null }
  | { kind: 'not_served' }
  | { kind: 'refused'; code: string; message: string; requestId: string | null }
  | { kind: 'error'; code: string; message: string; requestId: string | null };

export const IDLE: Load<never> = { kind: 'idle' };

function valueOf<T>(l: Load<T>): T | null {
  return l.kind === 'ready' ? l.value : l.kind === 'loading' ? l.before : null;
}

/** One read, never throwing. A later failure keeps the value read before, marked stale; a refusal drops it. */
export async function settle<T>(read: () => Promise<T>, before: Load<T>): Promise<Load<T>> {
  try {
    return { kind: 'ready', value: await read(), stale: null };
  } catch (e) {
    if (e instanceof AdminNotServedError) return { kind: 'not_served' };
    const requestId = e instanceof ApiError ? e.requestId : null;
    const code = e instanceof ApiError ? e.code : 'unknown';
    const message = e instanceof Error ? e.message : 'Unknown error';
    if (e instanceof ApiError && (e.status === 403 || e.status === 401)) return { kind: 'refused', code, message, requestId };
    const prev = valueOf(before);
    if (prev !== null) return { kind: 'ready', value: prev, stale: message };
    return { kind: 'error', code, message, requestId };
  }
}

export interface InfraStatus {
  federation: Load<AdminFederationStatus>;
  brokers: Load<AdminBrokerStatus>;
  proxy: Load<AdminProxyStatus>;
}

const NO_STATUS: InfraStatus = { federation: IDLE, brokers: IDLE, proxy: IDLE };

type InfraValue<K extends keyof InfraStatus> = InfraStatus[K] extends Load<infer V> ? V : never;

export interface Infra {
  nodes: Load<AdminNodeList>;
  status: InfraStatus;
  reload: () => void;
}


/**
 * The Infrastructure reads of the Fleet workspace, for an Instance Admin: the inventory (listNodes)
 * once the group is shown, and the broker, Proxy and federation status once an infrastructure route
 * is open (`withStatus`). `enabled` is the session's advisory `admin` capability: without it no
 * request is made at all. The reads are bounded (INFRA_READ_CONCURRENCY), nothing is polled, and
 * a read that ends after the page is gone changes nothing and starts nothing. `reload` reads again.
 */
export function useInfra(admin: AdminApiClient, enabled: boolean, online: boolean, withStatus: boolean): Infra {
  const [nodes, setNodes] = useState<Load<AdminNodeList>>(IDLE);
  const [status, setStatus] = useState<InfraStatus>(NO_STATUS);
  const [attempt, setAttempt] = useState(0);
  // The last settled reads, for a read that fails after one that worked.
  const lastNodes = useRef<Load<AdminNodeList>>(IDLE);
  const lastStatus = useRef<InfraStatus>(NO_STATUS);

  useEffect(() => {
    if (!enabled || !online) return;
    let live = true;
    const before = lastNodes.current;
    setNodes({ kind: 'loading', before: valueOf(before) });
    void (async () => {
      const next = await settle(() => admin.listNodes(), before);
      if (!live) return;
      lastNodes.current = next;
      setNodes(next);
    })();
    return () => {
      live = false;
    };
  }, [admin, enabled, online, attempt]);

  useEffect(() => {
    if (!enabled || !online || !withStatus) return;
    let live = true;
    const land = <K extends keyof InfraStatus>(key: K) => async (read: () => Promise<InfraValue<K>>) => {
      if (!live) return;
      const next = await settle(read, lastStatus.current[key] as Load<InfraValue<K>>);
      if (!live) return;
      lastStatus.current = { ...lastStatus.current, [key]: next };
      setStatus((cur) => ({ ...cur, [key]: next }));
    };
    const last = lastStatus.current;
    setStatus({
      federation: { kind: 'loading', before: valueOf(last.federation) },
      brokers: { kind: 'loading', before: valueOf(last.brokers) },
      proxy: { kind: 'loading', before: valueOf(last.proxy) },
    });
    const reads: Array<() => Promise<void>> = [
      () => land('federation')(() => admin.getFederationStatus()),
      () => land('brokers')(() => admin.getBrokerStatus()),
      () => land('proxy')(() => admin.getProxyStatus()),
    ];
    void mapBounded(reads, INFRA_READ_CONCURRENCY, (read) => read());
    return () => {
      live = false;
    };
  }, [admin, enabled, online, withStatus, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { nodes, status, reload };
}
