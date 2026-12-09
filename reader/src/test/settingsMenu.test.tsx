import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { fx } from './backend';

const signOut = vi.fn(async () => {});

const signedIn: AuthValue = {
  status: 'signedIn',
  session: fx.session as AuthValue['session'],
  devices: { status: 'idle' },
  api: createApiClient(),
  refreshSession: async () => null,
  loginPhase: 'idle',
  loginMessage: null,
  signOutError: null,
  codeAttemptsLeft: null,
  codeRetryAt: null,
  submitEmail: async () => {},
  submitCode: async () => {},
  restartLogin: () => {},
  signOut,
  loadDevices: async () => {},
};

function withCaps(caps: Record<string, string>): AuthValue {
  const session = signedIn.session!;
  return { ...signedIn, session: { ...session, capabilities: { ...session.capabilities, ...caps } } as AuthValue['session'] };
}

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(path: string, auth: AuthValue = signedIn) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404 })));
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthContext.Provider value={auth}>
        <Shell />
        <Where />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

const menu = () => within(screen.getByRole('navigation', { name: 'Settings' }));
const labels = () => menu().getAllByRole('link').map((l) => l.textContent);
const where = () => screen.getByTestId('where').textContent;

afterEach(() => {
  vi.unstubAllGlobals();
  signOut.mockClear();
});

describe('Settings menu', () => {
  it('shows the three base sections to every user, and a single h1', () => {
    renderAt('/settings');
    expect(labels()).toEqual(['User Settings', 'App Settings', 'Device Settings']);
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Settings']);
  });

  it('shows User Settings in the detail with /settings and marks it current', () => {
    renderAt('/settings');
    expect(menu().getByRole('link', { name: 'User Settings' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 2, name: 'User Settings' })).toBeInTheDocument();
    expect(screen.getByText('Alice (synthetic)')).toBeInTheDocument();
  });

  it.each([
    ['user', 'User Settings'],
    ['app', 'App Settings'],
    ['devices', 'Device Settings'],
  ])('marks only %s as current at its own route', (id, label) => {
    renderAt(`/settings/${id}`);
    const current = menu().getAllByRole('link').filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current.map((l) => l.textContent)).toEqual([label]);
    expect(screen.getByRole('link', { name: 'Back to settings' })).toHaveAttribute('href', '/settings');
  });

  it.each([
    ['unavailable', 'unavailable'],
    ['forbidden', 'forbidden'],
  ])('hides Fleet Settings when fleet is %s', (_n, state) => {
    renderAt('/settings', withCaps({ fleet: state }));
    expect(labels()).toEqual(['User Settings', 'App Settings', 'Device Settings']);
  });

  it('hides Fleet Settings when the session names no fleet capability', () => {
    const session = signedIn.session!;
    const caps = { ...session.capabilities } as unknown as Record<string, string>;
    delete caps.fleet;
    delete caps.admin;
    renderAt('/settings', { ...signedIn, session: { ...session, capabilities: caps } as unknown as AuthValue['session'] });
    expect(labels()).toEqual(['User Settings', 'App Settings', 'Device Settings']);
  });

  it('shows Fleet Settings only with fleet available, linking to the Fleet workspace', () => {
    renderAt('/settings/fleet', withCaps({ fleet: 'available', admin: 'unavailable' }));
    expect(labels()).toEqual(['User Settings', 'App Settings', 'Device Settings', 'Fleet Settings']);
    expect(screen.getByRole('heading', { level: 2, name: 'Fleet Settings' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Fleet' })).toHaveAttribute('href', '/fleet');
  });

  it('shows User Admin and System Settings only with admin available', () => {
    renderAt('/settings', withCaps({ fleet: 'unavailable', admin: 'available' }));
    expect(labels()).toEqual(['User Settings', 'App Settings', 'Device Settings', 'User Admin', 'System Settings']);
  });

  it('shows all six to an account with both roles', () => {
    renderAt('/settings', withCaps({ fleet: 'available', admin: 'available' }));
    expect(labels()).toHaveLength(6);
  });

  it.each(['users', 'system'])('shows an honest not-available state at /settings/%s for an admin, with no controls', (id) => {
    renderAt(`/settings/${id}`, withCaps({ admin: 'available' }));
    expect(screen.getByText('Not available yet')).toBeInTheDocument();
    expect(screen.getByText('This Backend does not offer it.')).toBeInTheDocument();
    const detail = within(screen.getByRole('region', { name: 'Settings detail' }));
    expect(detail.queryByRole('button')).toBeNull();
  });

  it.each([
    ['/settings/fleet', { fleet: 'unavailable', admin: 'available' }],
    ['/settings/fleet', { fleet: 'forbidden', admin: 'forbidden' }],
    ['/settings/users', { fleet: 'available', admin: 'unavailable' }],
    ['/settings/system', { fleet: 'available', admin: 'forbidden' }],
    ['/settings/system', {}],
  ])('redirects %s to /settings without the role (%j)', (path, caps) => {
    renderAt(path, withCaps({ fleet: 'unavailable', admin: 'unavailable', ...caps }));
    expect(where()).toBe('/settings');
    expect(screen.queryByText('Not available yet')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2, name: 'Fleet Settings' })).toBeNull();
  });

  it('redirects an unknown section to /settings', () => {
    renderAt('/settings/nope', withCaps({ admin: 'available' }));
    expect(where()).toBe('/settings');
  });

  it('sends the retired Nodes path to Device Settings', () => {
    renderAt('/nodes');
    expect(where()).toBe('/settings/devices');
    expect(screen.getByRole('heading', { level: 2, name: 'Your devices' })).toBeInTheDocument();
  });

  it('signs out from User Settings, and lists the session capabilities there', async () => {
    const user = userEvent.setup();
    renderAt('/settings/user');
    expect(screen.getByRole('heading', { level: 3, name: 'Capabilities of this session' })).toBeInTheDocument();
    expect(screen.getByText('devices').nextElementSibling).toHaveTextContent('available');
    expect(screen.getByText(/^Build:/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('shows the sign-out error in User Settings', () => {
    renderAt('/settings/user', { ...signedIn, signOutError: 'Could not sign out. Try again.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not sign out. Try again.');
  });

  it('shows offline and push settings and the diagnostics links in App Settings, not Sign out', () => {
    renderAt('/settings/app', withCaps({ web_push: 'available' }));
    expect(screen.getByRole('heading', { level: 2, name: 'App Settings' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Bluetooth diagnostics' })).toHaveAttribute('href', '/probe/ble');
    expect(screen.getByRole('link', { name: 'USB diagnostics' })).toHaveAttribute('href', '/probe/usb');
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });
});
