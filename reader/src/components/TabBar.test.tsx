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
  submitEmail: async () => {},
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
    ['a Fleet Owner', { fleet: 'available', admin: 'unavailable' }, 'The devices of the fleets you own are listed in Settings, under Your devices.'],
    ['an Instance Admin who owns no fleet', { fleet: 'unavailable', admin: 'available' }, 'The Deployment view for an Instance Admin is not in this Reader yet.'],
  ])('shows Fleet, third, to %s, and says what is not built', async (_who, caps, body) => {
    renderAt('/fleet', withCaps(caps));
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Chats', 'Map', 'Fleet', 'Settings']);
    expect(screen.getByRole('link', { name: 'Fleet' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('The Fleet workspace is not built yet')).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
  });

  it.each([
    ['both roles unavailable', { fleet: 'unavailable', admin: 'unavailable' }],
    ['both roles forbidden', { fleet: 'forbidden', admin: 'forbidden' }],
  ])('hides Fleet, and sends /fleet to Chats, with %s', (_why, caps) => {
    renderAt('/fleet', withCaps(caps));
    expect(screen.queryByRole('link', { name: 'Fleet' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Chats' })).toHaveAttribute('aria-current', 'page');
  });

  it('sends the retired Nodes path to Settings, where the account\'s devices are', () => {
    renderAt('/nodes');
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 2, name: 'Your devices' })).toBeInTheDocument();
    // One list of devices: no second heading for the Device Management API's devices.
    expect(screen.queryByRole('heading', { name: /managed devices/i })).toBeNull();
  });

  it.each(['/tools', '/fleet'])('sends %s to Chats', (path) => {
    renderAt(path);
    expect(screen.getByRole('link', { name: 'Chats' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: /Fleet|Tools|Nodes/ })).not.toBeInTheDocument();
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
