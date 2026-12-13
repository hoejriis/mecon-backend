/**
 * The transport of a handoff: a window message between two windows of the app (rule web-handoff).
 *
 * The window left opens the window to enter (`window.open`, which keeps the two connected), the window entered
 * says it is ready, the window left sends the handoff, and the window entered acknowledges it. At every step:
 *  - a message is sent with the other window's exact origin as its target, never "*", so a page of another origin
 *    cannot receive it;
 *  - a message is accepted only from the very window the pair is made of and from an origin the receiver's own
 *    verified catalogue lists as a cloud or proxy endpoint, so a page of another origin cannot inject one;
 *  - nothing is put in an address, in storage or in a message to any other origin: the address opened carries only
 *    a fragment that names the purpose.
 * Nothing seals the message; see the contract for what that protection covers and what it does not.
 */
import type { CatalogueEndpoint } from './catalogue';
import { HANDOFF_FRAGMENT, checkHandoff, senderEndpoint, type Handoff, type HandoffRefusal, type ReceiveContext } from './handoff';
import { webMayUse } from './identity';

export const MSG_READY = 'mecon-endpoint-handoff-ready';
export const MSG_HANDOFF = 'mecon-endpoint-handoff';
export const MSG_ACK = 'mecon-endpoint-handoff-ack';

export const HANDOFF_TIMEOUT_MS = 20_000;
export const READY_RETRY_MS = 1000;
export const READY_TRIES = 15;

/** What of a window the transport uses. */
export interface PeerWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export interface TransportEnv {
  /** Listens for window messages; returns the stop function. */
  listen(fn: (e: MessageLike) => void): () => void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
}

export type SendResult = 'delivered' | 'blocked' | 'timeout' | 'refused';

/**
 * The window left: opens the window to enter and hands over. `blocked` means the browser did not open the window
 * (no user tap): the caller shows a notice with a button and calls again from the tap. Nothing is hidden and
 * nothing is navigated without the handoff having arrived.
 */
export function sendHandoff(
  env: TransportEnv & { open(url: string): (PeerWindow & { closed?: boolean }) | null },
  a: { target: { origin: string }; handoff: Handoff; timeoutMs?: number },
): Promise<SendResult> {
  const url = new URL('/', a.target.origin).href + HANDOFF_FRAGMENT;
  return new Promise<SendResult>((resolve) => {
    // Listen before opening, so a quick answer is never missed.
    let win: (PeerWindow & { closed?: boolean }) | null = null;
    let timer: unknown = null;
    let stop: () => void = () => undefined;
    const done = (r: SendResult) => {
      stop();
      env.clearTimeout(timer);
      resolve(r);
    };
    stop = env.listen((e) => {
      // Only the window opened, and only from the origin it was opened at.
      if (!win || e.source !== win || e.origin !== a.target.origin) return;
      const m = e.data as { type?: unknown; ok?: unknown } | null;
      if (!m || typeof m !== 'object') return;
      if (m.type === MSG_READY) win.postMessage({ type: MSG_HANDOFF, handoff: a.handoff }, a.target.origin);
      else if (m.type === MSG_ACK) done(m.ok === true ? 'delivered' : 'refused');
    });
    win = env.open(url);
    if (!win) return done('blocked');
    timer = env.setTimeout(() => done('timeout'), a.timeoutMs ?? HANDOFF_TIMEOUT_MS);
  });
}

/** True when this window was opened to receive a handoff. */
export const isHandoffWindow = (hash: string, opener: unknown): boolean => hash === HANDOFF_FRAGMENT && !!opener;

export interface ReceiveEnv extends TransportEnv {
  opener: PeerWindow | null;
  /** This window's own origin. */
  ownOrigin: string;
}

/**
 * The window entered: tells the window that opened it, at each other cloud or proxy origin of the receiver's own
 * catalogue and no other (a message to an origin that is not the opener's is dropped by the browser), that it is
 * ready, and accepts one handoff. `onHandoff` runs only for a message that passed every check. Returns the stop
 * function.
 */
export function receiveHandoff(
  env: ReceiveEnv,
  context: () => ReceiveContext | null,
  onHandoff: (h: Handoff) => void,
  onRefused?: (reason: HandoffRefusal) => void,
): () => void {
  const opener = env.opener;
  if (!opener) return () => undefined;
  let finished = false;
  let timer: unknown;
  let tries = 0;
  const announce = () => {
    const ctx = context();
    if (finished || !ctx) return;
    const targets = ctx.endpoints.filter((e: CatalogueEndpoint) => webMayUse(e) && e.origin !== env.ownOrigin).map((e) => e.origin);
    for (const origin of new Set(targets)) opener.postMessage({ type: MSG_READY }, origin);
    if (++tries < READY_TRIES) timer = env.setTimeout(announce, READY_RETRY_MS);
  };
  const stopListening = env.listen((e) => {
    if (finished || e.source !== opener) return;
    const ctx = context();
    if (!ctx) return;
    // A message from an origin that is not a web endpoint of this Deployment is ignored and never answered.
    if (senderEndpoint(ctx, e.origin) === null) return;
    const m = e.data as { type?: unknown; handoff?: unknown } | null;
    if (!m || typeof m !== 'object' || m.type !== MSG_HANDOFF) return;
    const r = checkHandoff(m.handoff, ctx, e.origin);
    if (!r.ok) {
      onRefused?.(r.reason);
      opener.postMessage({ type: MSG_ACK, ok: false }, e.origin);
      return;
    }
    finished = true;
    env.clearTimeout(timer);
    onHandoff(r.handoff);
    opener.postMessage({ type: MSG_ACK, ok: true }, e.origin);
  });
  announce();
  return () => {
    finished = true;
    env.clearTimeout(timer);
    stopListening();
  };
}
