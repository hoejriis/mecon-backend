import { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { AuthProvider, useAuth } from '../auth/AuthContext';
import { LOGOUT_PENDING_KEY } from '../auth/logoutPending';
import { PENDING_KEY } from '../auth/pendingLogin';
import { createBackend, empty, fx, json, type Backend } from './backend';

let backend: Backend;
const holder: { v: ReturnType<typeof useAuth> | null } = { v: null };
const statuses: string[] = [];
const probe = () => holder.v!;

function Probe() {
  const auth = useAuth();
  useEffect(() => {
    holder.v = auth;
    statuses.push(auth.status);
  });
  return null;
}

function mount(path = '/settings') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <Probe />
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  holder.v = null;
  statuses.length = 0;
  backend = createBackend();
  vi.stubGlobal('fetch', backend.fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const confirmKey = 'POST /login/' + fx.loginStarted.request_id + '/confirm';
const pollKey = 'GET /login/' + fx.loginStarted.request_id;
const codeRejected = (left: number) =>
  json({ code: 'code_rejected', message: 'Wrong code.', request_id: 'req_synthetic_422', retryable: false, attempts_left: left }, 422);
const storePending = () =>
  localStorage.setItem(
    PENDING_KEY,
    JSON.stringify({ request_id: fx.loginStarted.request_id, expires_at: fx.loginStarted.expires_at }),
  );

describe('login', () => {
  it('walks email -> pending -> approved -> code -> signed in, honoring poll_after_ms', async () => {
    backend.on('GET /session', json(fx.error401, 401), json(fx.session));
    backend.on('POST /login', json(fx.loginStarted, 202));
    backend.on(pollKey, json(fx.loginPending), json(fx.loginApproved));
    backend.on(confirmKey, empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();

    await user.type(await screen.findByLabelText('Email address'), 'alice@example.invalid');
    // Copy must not reveal whether the address has an account.
    expect(screen.getByText(/If this address has an account, a sign-in link is on its way/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));

    expect(JSON.parse(backend.callsTo('POST /login')[0]!.body!)).toEqual({ email: 'alice@example.invalid' });
    expect(JSON.parse(localStorage.getItem(PENDING_KEY)!)).toEqual({
      request_id: fx.loginStarted.request_id,
      expires_at: fx.loginStarted.expires_at,
    });

    // Real time creeps under shouldAdvanceTime, so assert with margin around 2000 ms.
    await tick(1000);
    expect(backend.count(pollKey)).toBe(0);
    await tick(1500);
    expect(backend.count(pollKey)).toBe(1); // pending
    await tick(1000);
    expect(backend.count(pollKey)).toBe(1);
    await tick(1500);
    expect(backend.count(pollKey)).toBe(2); // approved

    // Approval signs nothing in: the Reader asks for the code, and stops polling.
    const field = await screen.findByLabelText('Confirmation code');
    expect(field).toHaveAttribute('autocomplete', 'one-time-code');
    expect(field).toHaveAttribute('inputmode', 'text');
    expect(field).toHaveFocus();
    expect(probe().status).toBe('signedOut');
    expect(backend.count('GET /session')).toBe(1);
    await tick(10_000);
    expect(backend.count(pollKey)).toBe(2);
    expect(localStorage.getItem(PENDING_KEY)).not.toBeNull(); // a reload resumes at the code step

    // Lower case, a space and a hyphen are accepted and normalised.
    await user.type(field, 'abcd-23 45');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    const confirm = backend.callsTo(confirmKey);
    expect(confirm).toHaveLength(1);
    expect(JSON.parse(confirm[0]!.body!)).toEqual({ code: 'ABCD2345' });
    expect(confirm[0]!.headers.get('X-CSRF-Token')).toBeNull();
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    expect(probe().status).toBe('signedIn');
  });

  it('resumes a stored pending request after a reload at the code step, without a new POST /login', async () => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401), json(fx.session));
    backend.on(pollKey, json(fx.loginApproved));
    backend.on(confirmKey, empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Confirmation code'), 'ABCD2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    expect(backend.count('POST /login')).toBe(0);
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it('a wrong code shows the attempts left and keeps the step; the right one then signs in', async () => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401), json(fx.session));
    backend.on(pollKey, json(fx.loginApproved));
    backend.on(confirmKey, codeRejected(3), empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const field = await screen.findByLabelText('Confirmation code');
    await user.type(field, 'WXYZ2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not right. 3 attempts left.');
    expect(probe().codeAttemptsLeft).toBe(3);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(probe().status).toBe('signedOut');
    expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();

    await user.clear(field);
    await user.type(field, 'ABCD2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    expect(backend.count(confirmKey)).toBe(2);
  });

  it('a code of the wrong shape is never sent', async () => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401));
    backend.on(pollKey, json(fx.loginApproved));
    backend.on(confirmKey, empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Confirmation code'), 'ABC0-1OI');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/8-character code/);
    expect(backend.count(confirmKey)).toBe(0);
  });

  it.each([
    ['the fifth wrong code (attempts_left 0)', codeRejected(0)],
    ['a 404 (ended or expired)', json({ code: 'not_found', message: 'x', request_id: 'r', retryable: false }, 404)],
  ])('%s ends the request: "Start again" returns to the email form', async (_name, answer) => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401));
    backend.on(pollKey, json(fx.loginApproved));
    backend.on(confirmKey, answer);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Confirmation code'), 'WXYZ2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/has ended.*Start again/);
    expect(probe().loginPhase).toBe('ended');
    expect(screen.queryByLabelText('Confirmation code')).toBeNull();
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    const polls = backend.count(pollKey);
    await tick(10_000);
    expect(backend.count(pollKey)).toBe(polls);
    await user.click(screen.getByRole('button', { name: 'Start again' }));
    expect(await screen.findByLabelText('Email address')).toBeInTheDocument();
    expect(backend.count('GET /session')).toBe(1);
  });

  it('a 429 shows the wait and holds the button until Retry-After has passed', async () => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401), json(fx.session));
    backend.on(pollKey, json(fx.loginApproved));
    backend.on(
      confirmKey,
      () =>
        new Response(JSON.stringify({ code: 'throttled', message: 'x', request_id: 'r', retryable: true }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        }),
      empty(),
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Confirmation code'), 'ABCD2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Wait 30 seconds, then try the code again.');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    await tick(31_000);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    expect(backend.count(confirmKey)).toBe(2);
  });

  it('a 409 not_approved goes back to waiting for the link and polls again', async () => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401));
    backend.on(pollKey, json(fx.loginApproved), json(fx.loginPending));
    backend.on(confirmKey, json({ code: 'not_approved', message: 'x', request_id: 'r', retryable: true }, 409));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Confirmation code'), 'ABCD2345');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Check your email')).toBeInTheDocument();
    await waitFor(() => expect(backend.count(pollKey)).toBe(2));
    expect(probe().loginPhase).toBe('waiting');
  });

  it('an already signed-in cookie skips login and drops any stale pending request', async () => {
    storePending();
    backend.on('GET /session', json(fx.session));
    mount();
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it.each([
    ['delivered', fx.loginDelivered],
    ['expired', fx.loginExpired],
  ])('%s is not a sign-in: clears the request and offers a new link', async (_name, body) => {
    storePending();
    backend.on('GET /session', json(fx.error401, 401));
    backend.on(pollKey, json(body));
    mount();
    expect(await screen.findByText(/expired or was already used\. Request a new one/)).toBeInTheDocument();
    expect(probe().status).toBe('signedOut');
    expect(backend.count('GET /session')).toBe(1); // never asked for a session
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
    expect(screen.getByLabelText('Email address')).toBeInTheDocument();
  });

  it('survives blocked storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    backend.on('GET /session', json(fx.error401, 401));
    backend.on('POST /login', json(fx.loginStarted, 202));
    backend.on(pollKey, json(fx.loginPending));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await user.type(await screen.findByLabelText('Email address'), 'a@example.invalid');
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    expect(await screen.findByText('Check your email')).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

describe('signed-in session', () => {
  it('a 401 from any call clears the session and cached data and shows login', async () => {
    backend.on('GET /session', json(fx.session));
    backend.on('GET /devices', json(fx.devicesOne), json(fx.error401, 401));
    mount('/settings/devices');
    expect(await screen.findByText('Synthetic Companion')).toBeInTheDocument();
    expect(probe().devices.status).toBe('ready');

    await act(() => probe().loadDevices()); // second call -> 401
    await waitFor(() => expect(probe().status).toBe('signedOut'));
    expect(probe().session).toBeNull();
    expect(probe().devices).toEqual({ status: 'idle' });
    expect(screen.queryByText('Synthetic Companion')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toBeInTheDocument();
  });

  it('shows a missing battery as unknown, never 0%', async () => {
    const item = { ...fx.devicesOne.items[0]!, battery_pct: null };
    backend.on('GET /session', json(fx.session));
    backend.on('GET /devices', json({ ...fx.devicesOne, items: [item] }));
    mount('/settings/devices');
    expect(await screen.findByText(/battery unknown/)).toBeInTheDocument();
    expect(screen.queryByText(/0%/)).not.toBeInTheDocument();
  });

  it('shows a known battery value', async () => {
    backend.on('GET /session', json(fx.session));
    backend.on('GET /devices', json(fx.devicesOne));
    mount('/settings/devices');
    expect(await screen.findByText(/battery 82%/)).toBeInTheDocument();
  });

  it('shows capabilities truthfully, and an unavailable devices capability fetches nothing', async () => {
    backend.on(
      'GET /session',
      json({ ...fx.session, capabilities: { ...fx.session.capabilities, devices: 'forbidden' } }),
    );
    mount('/settings/devices');
    expect(await screen.findByText('Not permitted')).toBeInTheDocument();
    expect(backend.count('GET /devices')).toBe(0);
  });

  it('settings lists each capability state', async () => {
    backend.on('GET /session', json(fx.session));
    mount('/settings');
    expect(await screen.findByText('Alice (synthetic)')).toBeInTheDocument();
    expect(screen.getByText('devices').nextElementSibling).toHaveTextContent('available');
    expect(screen.getByText('messaging').nextElementSibling).toHaveTextContent('unavailable');
  });

  it('logout sends the CSRF token, then clears everything and shows login', async () => {
    backend.on('GET /session', json(fx.session), json(fx.error401, 401));
    backend.on('POST /logout', empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByLabelText('Email address');
    const logout = backend.callsTo('POST /logout');
    expect(logout).toHaveLength(1);
    expect(logout[0]!.headers.get('X-CSRF-Token')).toBe(fx.session.csrf_token);
    expect(probe().session).toBeNull();
    expect(probe().devices).toEqual({ status: 'idle' });
  });
});

describe('logout the Backend cannot complete', () => {
  const unavailable = json({ code: 'unavailable', message: 'Try again.', request_id: 'req_synthetic_503', retryable: true }, 503);
  const noAnswer = () => {
    throw new TypeError('Failed to fetch');
  };
  const owed = () => localStorage.getItem(LOGOUT_PENDING_KEY) !== null;

  it.each([
    ['a 503', unavailable],
    ['a network error', noAnswer],
  ])('%s signs out locally, owes the server-side logout, and settles it once the Backend answers', async (_, failure) => {
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', failure, failure, empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByLabelText('Email address');
    expect(screen.queryByText('Could not sign out. Try again.')).toBeNull();
    expect(probe().session).toBeNull();
    expect(owed()).toBe(true);
    await waitFor(() => expect(backend.count('POST /logout')).toBe(2));
    expect(owed()).toBe(true);
    await tick(5000); // the retry backoff
    await waitFor(() => expect(owed()).toBe(false));
    expect(backend.count('POST /logout')).toBe(3);
    expect(probe().status).toBe('signedOut');
  });

  it('on the next start, logs out first (GET /session for the token only) and never adopts the session', async () => {
    localStorage.setItem(LOGOUT_PENDING_KEY, '1');
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', empty());
    mount('/settings');
    await screen.findByLabelText('Email address');
    await waitFor(() => expect(owed()).toBe(false));
    const order = backend.calls.filter((c) => c.api).map((c) => `${c.method} ${c.path}`);
    expect(order).toEqual(['GET /session', 'POST /logout']);
    expect(backend.callsTo('POST /logout')[0]!.headers.get('X-CSRF-Token')).toBe(fx.session.csrf_token);
    await tick(10_000);
    expect(statuses).not.toContain('signedIn');
    expect(probe().session).toBeNull();
  });

  it('on the next start, a 401 settles it without a logout request', async () => {
    localStorage.setItem(LOGOUT_PENDING_KEY, '1');
    backend.on('GET /session', json(fx.error401, 401));
    mount('/settings');
    await screen.findByLabelText('Email address');
    await waitFor(() => expect(owed()).toBe(false));
    expect(backend.count('POST /logout')).toBe(0);
  });

  it('while the Backend stays down, the marker stays and the user is never shown signed in', async () => {
    localStorage.setItem(LOGOUT_PENDING_KEY, '1');
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', unavailable);
    mount('/settings');
    await screen.findByLabelText('Email address');
    await tick(30_000);
    expect(backend.count('POST /logout')).toBeGreaterThanOrEqual(2);
    expect(owed()).toBe(true);
    expect(statuses).not.toContain('signedIn');
  });
});

describe('a login started while a logout is owed', () => {
  const unavailable = json({ code: 'unavailable', message: 'Try again.', request_id: 'req_synthetic_503', retryable: true }, 503);
  const owed = () => localStorage.getItem(LOGOUT_PENDING_KEY) !== null;
  const apiOrder = () => backend.calls.filter((c) => c.api).map((c) => `${c.method} ${c.path}`);

  // The background retry fails once at start (then waits 5 s), so what follows is the login's own settle.
  async function startLogin() {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.type(await screen.findByLabelText('Email address'), 'alice@example.invalid');
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await waitFor(() => expect(backend.count('POST /login')).toBe(1));
  }

  beforeEach(() => {
    localStorage.setItem(LOGOUT_PENDING_KEY, '1');
    backend.on('POST /login', json(fx.loginStarted, 202));
    backend.on('GET /login/' + fx.loginStarted.request_id, json(fx.loginPending));
  });

  it('logs out the old session first (GET /session for the token, then POST /logout) and clears the marker on 204', async () => {
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', unavailable, empty());
    await startLogin();
    const order = apiOrder();
    const login = order.indexOf('POST /login');
    expect(order.slice(0, login)).toEqual(['GET /session', 'POST /logout', 'GET /session', 'POST /logout']);
    expect(owed()).toBe(false);
    expect(statuses).not.toContain('signedIn');
  });

  it('a 401 on GET /session settles it with no logout POST, and the login proceeds', async () => {
    backend.on('GET /session', unavailable, json(fx.error401, 401));
    backend.on('POST /logout', empty());
    await startLogin();
    const order = apiOrder();
    expect(order.slice(0, order.indexOf('POST /login'))).toEqual(['GET /session', 'GET /session']);
    expect(backend.count('POST /logout')).toBe(0);
    expect(owed()).toBe(false);
  });

  it('a logout that still fails lets the login proceed with a warning; the confirmed code clears the marker', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', unavailable);
    backend.on('GET /login/' + fx.loginStarted.request_id, json(fx.loginPending), json(fx.loginApproved));
    backend.on(confirmKey, empty());
    await startLogin();
    const order = apiOrder();
    expect(order.slice(0, order.indexOf('POST /login'))).toEqual(['GET /session', 'POST /logout', 'GET /session', 'POST /logout']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/left to expire/);
    expect(owed()).toBe(true);
    expect(statuses).not.toContain('signedIn');
    await tick(3000); // poll_after_ms, then approved
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(await screen.findByLabelText('Confirmation code'), 'ABCD2345');
    expect(owed()).toBe(true); // approval alone replaces no cookie
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(probe().status).toBe('signedIn'));
    expect(owed()).toBe(false);
    const logouts = backend.count('POST /logout');
    await tick(60_000);
    expect(backend.count('POST /logout')).toBe(logouts); // the new session is never logged out
    warn.mockRestore();
  });

  it('while the login is pending, the background retry sends no logout traffic', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', unavailable);
    await startLogin(); // settles nothing: the logout keeps answering 503, so the marker stays
    expect(owed()).toBe(true);
    const sessions = backend.count('GET /session');
    const logouts = backend.count('POST /logout');
    await tick(60_000); // the login stays pending throughout; the background backoff would have fired several times
    expect(backend.count('GET /session')).toBe(sessions);
    expect(backend.count('POST /logout')).toBe(logouts);
    warn.mockRestore();
  });
});

describe('csrf_failed', () => {
  const newSession = { ...fx.session, csrf_token: 'csrf_synthetic_rotated_0000' };

  it('refetches the session and retries the write exactly once', async () => {
    backend.on('GET /session', json(fx.session), json(newSession));
    backend.on('POST /logout', json(fx.error403, 403), empty());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByLabelText('Email address');
    const logout = backend.callsTo('POST /logout');
    expect(logout.map((c) => c.headers.get('X-CSRF-Token'))).toEqual([
      fx.session.csrf_token,
      'csrf_synthetic_rotated_0000',
    ]);
    expect(backend.count('GET /session')).toBe(2);
  });

  it('a second csrf_failed surfaces an error and sends no third request', async () => {
    backend.on('GET /session', json(fx.session), json(newSession));
    backend.on('POST /logout', json(fx.error403, 403));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('Could not sign out. Try again.')).toBeInTheDocument();
    await tick(5000);
    expect(backend.count('POST /logout')).toBe(2);
    expect(backend.count('GET /session')).toBe(2);
    expect(probe().status).toBe('signedIn');
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  });

  it('a 403 with another code is not retried', async () => {
    backend.on('GET /session', json(fx.session));
    backend.on('POST /logout', json({ ...fx.error403, code: 'forbidden' }, 403));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount('/settings');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByText('Could not sign out. Try again.');
    expect(backend.count('POST /logout')).toBe(1);
  });
});
