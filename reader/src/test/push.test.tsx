import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { AuthProvider } from '../auth/AuthContext';
import { createBackend, empty, json, sessionWith, type Backend } from './backend';

// The Reader's Web Push wiring: the settings panel, the re-registration on start and the clean-up before sign-out.
// The browser side (permission, PushManager) is the push module's and is mocked here; its own tests cover it.
const push = vi.hoisted(() => ({
  enablePush: vi.fn(async () => ({ id: 'psub_1' })),
  disablePush: vi.fn(async () => undefined),
  syncPush: vi.fn(async () => null),
  pushOnSignOut: vi.fn(async () => undefined),
  support: 'supported' as string,
}));
vi.mock('../push/webPush', () => ({
  browserPushEnv: () => ({}),
  pushSupport: () => push.support,
  enablePush: push.enablePush,
  disablePush: push.disablePush,
  syncPush: push.syncPush,
  pushOnSignOut: push.pushOnSignOut,
}));

let backend: Backend;
const sub = (current: boolean) => ({ id: 'psub_1', endpoint_origin: 'https://push.example.test', current, created_at: '2030-01-01T00:00:00Z', last_delivered_at: null });
const prefs = (over = {}) => ({ direct: true, channels: false, muted_conversation_ids: [], revision: 0, ...over });

function mount(path = '/settings/app') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  backend = createBackend();
  vi.stubGlobal('fetch', backend.fetchMock);
  for (const f of [push.enablePush, push.disablePush, push.syncPush, push.pushOnSignOut]) f.mockClear();
  push.support = 'supported';
});
afterEach(() => vi.unstubAllGlobals());

describe('Web Push in the Reader', () => {
  it('re-registers on start when the Backend serves Web Push, and shows the panel', async () => {
    backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
    backend.on('GET /push/subscriptions', json({ items: [], next_cursor: null, as_of: '2030-01-01T00:00:00Z' }));
    backend.on('GET /push/preferences', json(prefs()));
    mount();
    expect(await screen.findByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
    await waitFor(() => expect(push.syncPush).toHaveBeenCalledTimes(1));
  });

  it('shows no panel and does nothing on start when the Backend does not serve Web Push', async () => {
    backend.on('GET /session', json(sessionWith({ web_push: 'unavailable' })));
    mount();
    await screen.findByRole('heading', { name: 'App Settings' });
    expect(screen.queryByRole('heading', { name: 'Notifications' })).toBeNull();
    expect(push.syncPush).not.toHaveBeenCalled();
    expect(backend.calls.some((c) => c.path.startsWith('/push'))).toBe(false);
  });

  it('turns notifications on, then off, and sends a test, for this device', async () => {
    backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
    backend.on('GET /push/subscriptions', json({ items: [], next_cursor: null, as_of: 'x' }), json({ items: [sub(true)], next_cursor: null, as_of: 'x' }));
    backend.on('GET /push/preferences', json(prefs()));
    backend.on('POST /push/subscriptions/psub_1/test', json({ subscription_id: 'psub_1', accepted_at: 'x' }, 202));
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect(push.enablePush).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByRole('button', { name: 'Send a test notification' }));
    await screen.findByText('A test notification is on its way.');
    expect(backend.count('POST /push/subscriptions/psub_1/test')).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Turn off on this device' }));
    expect(push.disablePush).toHaveBeenCalledTimes(1);
  });

  it('changes a preference with the revision it read', async () => {
    backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
    backend.on('GET /push/subscriptions', json({ items: [sub(true)], next_cursor: null, as_of: 'x' }));
    backend.on('GET /push/preferences', json(prefs({ revision: 3 })), json(prefs({ channels: true, revision: 4 })));
    backend.on('PATCH /push/preferences', json(prefs({ channels: true, revision: 4 })));
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('checkbox', { name: 'Channel messages' }));
    await waitFor(() => expect(backend.count('PATCH /push/preferences')).toBe(1));
    expect(JSON.parse(backend.callsTo('PATCH /push/preferences')[0]!.body!)).toEqual({ channels: true, expected_revision: 3 });
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Channel messages' }) as HTMLInputElement).checked).toBe(true));
  });

  it('on iPhone outside the home screen it explains how to install, and offers no button', async () => {
    push.support = 'needs-install';
    backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
    backend.on('GET /push/subscriptions', json({ items: [], next_cursor: null, as_of: 'x' }));
    backend.on('GET /push/preferences', json(prefs()));
    mount();
    await screen.findByText(/added to the home screen/);
    expect(screen.queryByRole('button', { name: 'Turn on notifications' })).toBeNull();
  });

  it('where this browser cannot be notified, still shows the account preferences, and no device button', async () => {
    for (const support of ['denied', 'needs-install', 'unsupported']) {
      push.support = support;
      backend = createBackend();
      vi.stubGlobal('fetch', backend.fetchMock);
      backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
      backend.on('GET /push/subscriptions', json({ items: [sub(false)], next_cursor: null, as_of: 'x' }));
      backend.on('GET /push/preferences', json(prefs({ channels: true })));
      const view = mount();
      expect(((await screen.findByRole('checkbox', { name: 'Channel messages' })) as HTMLInputElement).checked).toBe(true);
      expect(screen.queryByRole('button', { name: /Turn on notifications|Turn off on this device|Send a test notification/ })).toBeNull();
      view.unmount();
    }
  });

  it('cleans up push before the logout request', async () => {
    backend.on('GET /session', json(sessionWith({ web_push: 'available' })));
    backend.on('GET /push/subscriptions', json({ items: [sub(true)], next_cursor: null, as_of: 'x' }));
    backend.on('GET /push/preferences', json(prefs()));
    let logoutSeenBeforeCleanup = false;
    push.pushOnSignOut.mockImplementationOnce(async () => {
      logoutSeenBeforeCleanup = backend.count('POST /logout') > 0;
    });
    backend.on('POST /logout', empty());
    const user = userEvent.setup();
    mount('/settings/user');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(backend.count('POST /logout')).toBe(1));
    expect(push.pushOnSignOut).toHaveBeenCalledTimes(1);
    expect(logoutSeenBeforeCleanup).toBe(false);
  });
});
