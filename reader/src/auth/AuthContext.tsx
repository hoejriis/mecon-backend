import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  createApiClient,
  isWellFormedLoginCode,
  LOGIN_CODE_LENGTH,
  normaliseLoginCode,
  type ApiClient,
} from '../api/client';
import type { Device, Session } from '../api/types';
import { browserPushEnv, pushOnSignOut, syncPush } from '../push/webPush';
import { clearLogoutPending, isLogoutPending, markLogoutPending } from './logoutPending';
import { clearPending, loadPending, savePending, type PendingLogin } from './pendingLogin';

export type AuthStatus = 'loading' | 'signedOut' | 'signedIn';
/**
 * `waiting`: the mail is on its way and the request is polled. `code`: the link was approved and the
 * Reader asks for the confirmation code the link's page shows. `confirming`: a code is being checked.
 * `ended`: the request ended while the code was asked for (too many wrong codes, or it expired); the
 * user starts again.
 */
export type LoginPhase = 'idle' | 'sending' | 'waiting' | 'code' | 'confirming' | 'ended' | 'expired' | 'error';
export type DevicesState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; items: Device[] }
  | { status: 'error'; message: string };

const DEFAULT_POLL_MS = 2000;
const MIN_POLL_MS = 500;
const MAX_BACKOFF_MS = 30_000;
/** Session-load retry while the Backend is unreachable: 5 s, doubling, capped at 60 s. */
export const SESSION_RETRY_FIRST_MS = 5000;
export const SESSION_RETRY_MAX_MS = 60_000;
export const sessionRetryDelay = (failures: number): number =>
  Math.min(SESSION_RETRY_FIRST_MS * 2 ** Math.max(failures - 1, 0), SESSION_RETRY_MAX_MS);
/** The app-start session read gives up after this long: a request that hangs (no route, half-up network) counts as unreachable. */
export const SESSION_READ_TIMEOUT_MS = 8000;
const UNREACHABLE_COPY = 'Could not reach the Backend. Check your connection and reload.';

export interface AuthValue {
  status: AuthStatus;
  session: Session | null;
  devices: DevicesState;
  /** The session-aware client; M2 calls are gated by session.capabilities. */
  api: ApiClient;
  /** Refetch GET /session (capabilities may have changed). */
  refreshSession(): Promise<Session | null>;
  loginPhase: LoginPhase;
  loginMessage: string | null;
  signOutError: string | null;
  /** In the code step: how many more codes the Backend takes, after a wrong one; null before any. */
  codeAttemptsLeft: number | null;
  /** In the code step: the time (epoch ms) before which the Backend refuses another code (429), else null. */
  codeRetryAt: number | null;
  submitEmail(email: string): Promise<void>;
  /** Send the confirmation code of the approved login (lower case, spaces and hyphens are accepted). */
  submitCode(code: string): Promise<void>;
  restartLogin(): void;
  signOut(): Promise<void>;
  loadDevices(): Promise<void>;
}

export const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const v = useContext(AuthContext);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [session, setSession] = useState<Session | null>(null);
  const [devices, setDevices] = useState<DevicesState>({ status: 'idle' });
  const [loginPhase, setLoginPhase] = useState<LoginPhase>('idle');
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [codeAttemptsLeft, setCodeAttemptsLeft] = useState<number | null>(null);
  const [codeRetryAt, setCodeRetryAt] = useState<number | null>(null);
  const [pending, setPending] = useState<PendingLogin | null>(null);
  // A server-side logout still owed (see logoutPending.ts). Read once at start.
  const [logoutPending, setLogoutPending] = useState<boolean>(() => isLogoutPending());
  const logoutPendingRef = useRef(logoutPending); // kept equal to the state wherever it changes
  const pollNowRef = useRef(false);

  // Any 401 clears the session and every cache derived from it.
  const dropSession = useCallback(() => {
    setSession(null);
    setDevices({ status: 'idle' });
    setStatus('signedOut');
  }, []);
  const api = useMemo(() => createApiClient({ onUnauthorized: dropSession }), [dropSession]);

  const finishSignedIn = useCallback((s: Session) => {
    setSession(s);
    setStatus('signedIn');
    setLoginPhase('idle');
    setLoginMessage(null);
  }, []);

  // App start: resume a stored pending login, else look for a session. While the
  // Backend is unreachable (network error, or an answer that is not a session or a 401, as when
  // the Backend is briefly without the Reader API) the read-only GET /session is retried with a
  // bounded backoff, so the page recovers by itself. Only this read is retried; no write is.
  useEffect(() => {
    const ctl = new AbortController();
    const { signal } = ctl;
    (async () => {
      let failures = 0;
      // A logout still owed: never adopt the session that cookie names; the logout effect settles it.
      for (; !logoutPendingRef.current; ) {
        try {
          const readCtl = new AbortController();
          const timer = setTimeout(() => readCtl.abort(), SESSION_READ_TIMEOUT_MS);
          let s: Session;
          try {
            s = await api.getSession({ signal: readCtl.signal });
          } finally {
            clearTimeout(timer);
          }
          if (signal.aborted) return;
          if (logoutPendingRef.current) break;
          clearPending();
          finishSignedIn(s);
          return;
        } catch (e) {
          if (signal.aborted) return;
          if (e instanceof ApiError && e.status === 401) break;
          failures += 1;
          setStatus('signedOut');
          setLoginPhase('error');
          setLoginMessage(UNREACHABLE_COPY);
          await sleep(sessionRetryDelay(failures), signal);
          if (signal.aborted) return;
        }
      }
      setStatus('signedOut');
      // The copy of an earlier failed attempt goes; a login the user started meanwhile stays.
      setLoginMessage((m) => (m === UNREACHABLE_COPY ? null : m));
      setLoginPhase((p) => (p === 'error' ? 'idle' : p));
      const stored = loadPending();
      if (stored) {
        setPending(stored);
        pollNowRef.current = true;
        setLoginPhase('waiting');
      }
    })();
    return () => ctl.abort();
  }, [api, finishSignedIn]);

  // One attempt at a server-side logout that could not complete: GET /session only for the CSRF
  // token, then POST /logout. The session is never adopted. Settled (marker cleared) on 204 or 401;
  // returns false on anything else. `stillOwed` is checked between the two requests.
  //
  // Race with a new login: the background loop below does not run while a login is pending, so its
  // requests never overlap one. If a POST /logout were still to land just after approval, it would carry
  // the new cookie with the old session's CSRF token and the Backend would refuse it (403). That is safe
  // only while the token stays bound to its session: if that binding ever loosens, this becomes a race
  // that logs the new session out.
  const settleOwedLogout = useCallback(
    async (stillOwed: () => boolean): Promise<boolean> => {
      try {
        await api.getSession(); // the token only
        if (!stillOwed()) return false;
        await api.logout();
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 401)) return false;
      }
      clearLogoutPending();
      api.reset();
      logoutPendingRef.current = false;
      setLogoutPending(false);
      return true;
    },
    [api],
  );

  // Settle an owed logout before any session is adopted, retrying with the session-load backoff so it
  // completes the next time the Backend answers.
  useEffect(() => {
    if (!logoutPending || pending) return; // never while a login is pending (see settleOwedLogout)
    const ctl = new AbortController();
    const { signal } = ctl;
    (async () => {
      let failures = 0;
      while (logoutPendingRef.current && !signal.aborted) {
        if (await settleOwedLogout(() => logoutPendingRef.current && !signal.aborted)) return;
        if (signal.aborted) return;
        failures += 1;
        await sleep(sessionRetryDelay(failures), signal);
      }
    })();
    return () => ctl.abort();
  }, [logoutPending, pending, settleOwedLogout]);

  // Poll the pending login until it is approved, delivered, expired or times out.
  useEffect(() => {
    if (!pending) return;
    const ctl = new AbortController();
    const { signal } = ctl;
    const startNow = pollNowRef.current;
    pollNowRef.current = false;
    const expireLocally = (msg: string) => {
      clearPending();
      setPending(null);
      setLoginPhase('expired');
      setLoginMessage(msg);
    };
    const EXPIRED_COPY = 'This link expired or was already used. Request a new one.';
    (async () => {
      let delay = startNow ? 0 : DEFAULT_POLL_MS;
      let failures = 0;
      while (!signal.aborted) {
        if (delay > 0) await sleep(delay, signal);
        if (signal.aborted) return;
        if (Date.parse(pending.expires_at) <= Date.now()) return expireLocally(EXPIRED_COPY);
        try {
          const res = await api.pollLogin(pending.request_id);
          if (signal.aborted) return;
          failures = 0;
          if (res.state === 'approved') {
            // The link was approved; no poll carries a session. Ask for the code its page shows.
            setLoginPhase('code');
            setLoginMessage(null);
            return;
          }
          if (res.state === 'delivered' || res.state === 'expired') {
            return expireLocally(EXPIRED_COPY);
          }
          delay = Math.max(res.poll_after_ms ?? DEFAULT_POLL_MS, MIN_POLL_MS);
        } catch {
          if (signal.aborted) return;
          failures += 1;
          delay = Math.min(DEFAULT_POLL_MS * 2 ** failures, MAX_BACKOFF_MS);
        }
      }
    })();
    return () => ctl.abort();
  }, [pending, api]);

  // The 429 wait in the code step ends by itself.
  useEffect(() => {
    if (codeRetryAt === null) return;
    const t = setTimeout(() => {
      setCodeRetryAt(null);
      setLoginMessage(null);
    }, Math.max(codeRetryAt - Date.now(), 0));
    return () => clearTimeout(t);
  }, [codeRetryAt]);

  const resetCodeStep = useCallback(() => {
    setCodeAttemptsLeft(null);
    setCodeRetryAt(null);
  }, []);

  const endLogin = useCallback(
    (msg: string) => {
      clearPending();
      setPending(null);
      resetCodeStep();
      setLoginPhase('ended');
      setLoginMessage(msg);
    },
    [resetCodeStep],
  );

  const submitCode = useCallback(
    async (typed: string) => {
      if (!pending) return;
      const code = normaliseLoginCode(typed);
      // A code of the wrong shape is never sent, so it costs no attempt.
      if (!isWellFormedLoginCode(code)) {
        setLoginMessage(
          `Enter the ${LOGIN_CODE_LENGTH}-character code shown on the page the link opened. It has no 0, 1, I, L or O.`,
        );
        return;
      }
      if (Date.parse(pending.expires_at) <= Date.now()) {
        return endLogin('This sign-in request expired. Start again.');
      }
      setLoginPhase('confirming');
      setLoginMessage(null);
      try {
        await api.confirmLogin(pending.request_id, code);
      } catch (e) {
        if (e instanceof ApiError && e.status === 422 && e.code === 'code_rejected') {
          const left = e.attemptsLeft;
          if (left === 0) return endLogin('That code was wrong too many times, so this sign-in request has ended. Start again.');
          setCodeAttemptsLeft(left);
          setLoginPhase('code');
          setLoginMessage(
            left === null
              ? 'That code is not right. Check it and try again.'
              : `That code is not right. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`,
          );
          return;
        }
        if (e instanceof ApiError && e.status === 404) {
          return endLogin('This sign-in request has ended (it expired, or the code was wrong too many times). Start again.');
        }
        if (e instanceof ApiError && e.status === 409) {
          // Not approved after all: the code was not checked and no attempt counted. Wait for the link again.
          setLoginPhase('waiting');
          setLoginMessage(null);
          pollNowRef.current = true;
          setPending({ ...pending });
          return;
        }
        if (e instanceof ApiError && e.status === 429) {
          const secs = e.retryAfterMs === null ? null : Math.max(Math.ceil(e.retryAfterMs / 1000), 1);
          setCodeRetryAt(Date.now() + (e.retryAfterMs ?? 30_000));
          setLoginPhase('code');
          setLoginMessage(
            secs === null
              ? 'Too many attempts. Wait a moment, then try the code again.'
              : `Too many attempts. Wait ${secs} ${secs === 1 ? 'second' : 'seconds'}, then try the code again.`,
          );
          return;
        }
        setLoginPhase('code');
        setLoginMessage('Could not check the code. Try again.');
        return;
      }
      // 204: the Backend set the session cookie. It replaced the one whose logout was owed, so that
      // session is gone from here.
      clearLogoutPending();
      logoutPendingRef.current = false;
      setLogoutPending(false);
      clearPending();
      setPending(null);
      resetCodeStep();
      try {
        finishSignedIn(await api.getSession());
      } catch {
        setStatus('signedOut');
        setLoginPhase('error');
        setLoginMessage(UNREACHABLE_COPY);
      }
    },
    [api, pending, endLogin, finishSignedIn, resetCodeStep],
  );

  const submitEmail = useCallback(
    async (email: string) => {
      setLoginPhase('sending');
      setLoginMessage(null);
      resetCodeStep();
      // A logout still owed is settled first, with the old cookie still in the jar: a new login would
      // replace the cookie and leave that session valid on the server until it expires.
      if (logoutPendingRef.current && !(await settleOwedLogout(() => logoutPendingRef.current))) {
        console.warn('Reader: the earlier server-side logout could not complete; that session is left to expire.');
      }
      try {
        const started = await api.startLogin(email.trim());
        const p = { request_id: started.request_id, expires_at: started.expires_at };
        savePending(p);
        setPending(p);
        setLoginPhase('waiting');
      } catch (e) {
        setLoginPhase('error');
        setLoginMessage(
          e instanceof ApiError && e.status === 422
            ? 'Enter a valid email address.'
            : e instanceof ApiError && e.status === 429
              ? 'Too many attempts. Wait a moment and try again.'
              : 'Could not send the request. Try again.',
        );
      }
    },
    [api, settleOwedLogout, resetCodeStep],
  );

  const restartLogin = useCallback(() => {
    clearPending();
    setPending(null);
    resetCodeStep();
    setLoginPhase('idle');
    setLoginMessage(null);
  }, [resetCodeStep]);

  // Sign out. A 403 (csrf_failed after the one refetch and retry, or origin_rejected) keeps the user
  // signed in with an error. A 503 or no answer signs out locally anyway and owes the server-side
  // logout, which the logout effect retries; until then the session is never used.
  const signOut = useCallback(async () => {
    setSignOutError(null);
    let owed = false;
    // Web Push: unregister this browser and unsubscribe it first (bounded, best effort), so the next person to sign
    // in here is not notified for this account. The Backend also deletes it when the session ends.
    await pushOnSignOut(api, browserPushEnv());
    try {
      await api.logout();
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setSignOutError('Could not sign out. Try again.');
        return;
      }
      owed = !(e instanceof ApiError && e.status === 401);
    }
    if (owed) markLogoutPending();
    else clearLogoutPending();
    logoutPendingRef.current = owed;
    api.reset();
    clearPending();
    setPending(null);
    setLoginPhase('idle');
    dropSession();
    setLogoutPending(owed);
  }, [api, dropSession]);

  // Web Push: on every start with a session, register this browser's existing subscription again (bound to this
  // session, with the Backend's current key). Silent: a failure leaves notifications as they were.
  const pushUser = session?.user.id ?? null;
  const pushCap = session?.capabilities.web_push ?? 'unavailable';
  useEffect(() => {
    if (!pushUser || pushCap !== 'available') return;
    void syncPush(api, browserPushEnv()).catch(() => undefined);
  }, [api, pushUser, pushCap]);

  const loadDevices = useCallback(async () => {
    setDevices({ status: 'loading' });
    try {
      const list = await api.listDevices();
      setDevices({ status: 'ready', items: list.items });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return; // dropSession already ran
      setDevices({ status: 'error', message: 'Could not load your devices.' });
    }
  }, [api]);

  const refreshSession = useCallback(async () => {
    try {
      const s = await api.getSession();
      setSession(s);
      return s;
    } catch {
      return null; // a 401 already ran dropSession
    }
  }, [api]);

  const value: AuthValue = {
    status,
    session,
    devices,
    api,
    refreshSession,
    loginPhase,
    loginMessage,
    signOutError,
    codeAttemptsLeft,
    codeRetryAt,
    submitEmail,
    submitCode,
    restartLogin,
    signOut,
    loadDevices,
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
