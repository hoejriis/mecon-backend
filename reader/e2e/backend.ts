import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page, Request } from '@playwright/test';

const FIX = resolve(process.cwd(), '../contracts/reader-api/v1/fixtures');
export const fixture = (name: string) => JSON.parse(readFileSync(resolve(FIX, `${name}.json`), 'utf8'));

/** The synthetic confirmation code the approved link's page would show. */
export const LOGIN_CODE = 'ABCD2345';
const CODE_ATTEMPTS = 5;

export interface MockState {
  signedIn: boolean;
  polls: number;
  /** Bodies of every POST /login/{id}/confirm, in order. */
  confirms: unknown[];
  /** Wrong codes left before the request ends (the contract's 5, counting down). */
  attemptsLeft: number;
  /** The request ended: by the fifth wrong code, or after the correct one signed in. */
  loginEnded: boolean;
  logoutCsrf: string[];
  requests: Request[];
}

/** Intercepts every /api/reader/v1/* call and answers from the contract fixtures. */
export async function mockBackend(page: Page, opts: { approveAfterPolls?: number } = {}): Promise<MockState> {
  const state: MockState = {
    signedIn: false,
    polls: 0,
    confirms: [],
    attemptsLeft: CODE_ATTEMPTS,
    loginEnded: false,
    logoutCsrf: [],
    requests: [],
  };
  const approveAfter = opts.approveAfterPolls ?? 2;
  const started = fixture('login-started');
  const j = (status: number, body: unknown) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  // The reference Backend does not serve the Device Management API: answer as a Backend without the route (404, no error body).
  await page.route('**/api/device-management/v1/**', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }));
  await page.route('**/api/reader/v1/**', async (route) => {
    const req = route.request();
    state.requests.push(req);
    const path = new URL(req.url()).pathname.replace('/api/reader/v1', '');
    const m = req.method();
    if (m === 'GET' && path === '/session') {
      return route.fulfill(state.signedIn ? j(200, fixture('session-device-user')) : j(401, fixture('error-401')));
    }
    if (m === 'POST' && path === '/login') return route.fulfill(j(202, started));
    if (m === 'GET' && path === `/login/${started.request_id}`) {
      state.polls += 1;
      // Draft 19: no poll carries a session; `approved` asks for the code.
      if (state.loginEnded) return route.fulfill(j(200, state.signedIn ? fixture('login-delivered') : fixture('login-expired')));
      if (state.polls >= approveAfter) return route.fulfill(j(200, fixture('login-approved')));
      return route.fulfill(j(200, { ...fixture('login-pending'), poll_after_ms: 500 }));
    }
    if (m === 'POST' && path === `/login/${started.request_id}/confirm`) {
      const body: unknown = req.postDataJSON();
      state.confirms.push(body);
      const err = (status: number, code: string, extra: Record<string, unknown> = {}) =>
        j(status, { code, message: 'x', request_id: 'r', retryable: false, ...extra });
      if (state.loginEnded) return route.fulfill(err(404, 'not_found'));
      if (state.polls < approveAfter) return route.fulfill(err(409, 'not_approved'));
      const code = (body as { code?: unknown } | null)?.code;
      if (code === LOGIN_CODE) {
        state.signedIn = true;
        state.loginEnded = true;
        return route.fulfill({ status: 204 });
      }
      state.attemptsLeft -= 1;
      if (state.attemptsLeft === 0) state.loginEnded = true;
      return route.fulfill(err(422, 'code_rejected', { attempts_left: state.attemptsLeft }));
    }
    if (m === 'GET' && path === '/devices') return route.fulfill(j(200, fixture('devices-one')));
    if (m === 'GET' && path === '/health') return route.fulfill(j(200, fixture('health')));
    if (m === 'POST' && path === '/logout') {
      state.logoutCsrf.push(req.headers()['x-csrf-token'] ?? '');
      state.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill(j(404, { code: 'not_found', message: 'x', request_id: 'r', retryable: false }));
  });
  return state;
}
