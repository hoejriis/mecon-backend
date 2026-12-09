import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { fx } from '../test/backend';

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
  signOut: async () => {},
  loadDevices: async () => {},
};

function withCaps(caps: Record<string, string>): AuthValue {
  const session = signedIn.session!;
  return { ...signedIn, session: { ...session, capabilities: { ...session.capabilities, ...caps } } as AuthValue['session'] };
}

function renderAt(path: string, auth: AuthValue = signedIn) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthContext.Provider value={auth}>
        <Shell />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

describe('TabBar', () => {
  it('is a labelled nav landmark with Chats, Map and Settings in order, and no Nodes, Tools or Fleet', () => {
    renderAt('/chats');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const links = within(nav).getAllByRole('link');
    // The session fixture names no fleet or admin role, so Fleet is not shown.
    expect(links.map((l) => l.textContent)).toEqual(['Chats', 'Map', 'Settings']);
  });

  it.each([
    ['a Fleet Owner', { fleet: 'available', admin: 'unavailable' }],
    ['an Instance Admin who owns no fleet', { fleet: 'unavailable', admin: 'available' }],
  ])('shows Fleet, third, to %s, and opens the Fleet workspace', async (_who, caps) => {
    // The workspace reads the Device Management API; this Backend does not serve it.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404 })));
    renderAt('/fleet', withCaps(caps));
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Chats', 'Map', 'Fleet', 'Settings']);
    expect(screen.getByRole('link', { name: 'Fleet' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1, name: 'Fleet' })).toBeInTheDocument();
    // The devices are not served; an Instance Admin's Infrastructure group is not served either.
    const notServed = await screen.findAllByText('Not served');
    expect(notServed).toHaveLength(caps.admin === 'available' ? 2 : 1);
    vi.unstubAllGlobals();
  });

  it.each([
    ['both roles unavailable', { fleet: 'unavailable', admin: 'unavailable' }],
    ['both roles forbidden', { fleet: 'forbidden', admin: 'forbidden' }],
  ])('hides Fleet, and refuses a direct /fleet, with %s', (_why, caps) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    renderAt('/fleet', withCaps(caps));
    expect(screen.queryByRole('link', { name: 'Fleet' })).not.toBeInTheDocument();
    expect(screen.getByText('Fleet is not available to your account')).toBeInTheDocument();
    // Refused from the session alone: no Device Management read is made.
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('sends the retired Nodes path to Device Settings, where the account\'s devices are', () => {
    renderAt('/nodes');
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 2, name: 'Your devices' })).toBeInTheDocument();
    // One list of devices: no second heading for the Device Management API's devices.
    expect(screen.queryByRole('heading', { name: /managed devices/i })).toBeNull();
  });

  it('sends /tools to Chats', () => {
    renderAt('/tools');
    expect(screen.getByRole('link', { name: 'Chats' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: /Fleet|Tools|Nodes/ })).not.toBeInTheDocument();
  });

  it('refuses a direct /fleet for a Device User, with no Fleet tab', () => {
    renderAt('/fleet/d/dev-1');
    expect(screen.queryByRole('link', { name: 'Fleet' })).not.toBeInTheDocument();
    expect(screen.getByText('Fleet is not available to your account')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Back to fleet' })).not.toBeInTheDocument();
  });

  it.each([
    ['/chats', 'Chats'],
    ['/map', 'Map'],
    ['/settings', 'Settings'],
  ])('marks only %s as aria-current', (path, label) => {
    renderAt(path);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const current = within(nav).getAllByRole('link').filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current.map((l) => l.textContent)).toEqual([label]);
  });

  it('redirects / to Chats', () => {
    renderAt('/');
    expect(screen.getByRole('link', { name: 'Chats' })).toHaveAttribute('aria-current', 'page');
  });

  it('is keyboard operable', async () => {
    const user = userEvent.setup();
    renderAt('/chats');
    const settings = screen.getByRole('link', { name: 'Settings' });
    settings.focus();
    await user.keyboard('{Enter}');
    expect(settings).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
  });

  it('shows an honest unavailable state for a capability the Backend lacks', () => {
    renderAt('/chats');
    expect(screen.getByText('Not available')).toBeInTheDocument();
  });
});
