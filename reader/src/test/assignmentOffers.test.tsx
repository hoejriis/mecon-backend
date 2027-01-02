import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createApiClient } from '../api/client';
import { AuthContext, type AuthValue } from '../auth/AuthContext';
import { Shell } from '../App';
import { createBackend, fx, json, sessionWith, type Backend } from './backend';

const offer = (id: string, label: string, over: Record<string, unknown> = {}) => ({
  id,
  device: { id: `dev_${id}`, role: 'companion', label },
  offered_by: { display_name: 'Olga (synthetic)' },
  created_at: '2030-01-01T00:00:00Z',
  expires_at: '2030-01-08T00:00:00Z',
  state: 'pending',
  ...over,
});
const list = (...items: unknown[]) => ({ items, next_cursor: null });
const err = (status: number, code: string) => json({ code, message: code, request_id: 'req_1', retryable: false }, status);

async function setup(b: Backend, caps: Record<string, string>) {
  const session = sessionWith({ devices: 'available', ...caps } as never);
  b.on('GET /session', json(session));
  vi.stubGlobal('fetch', b.fetchMock);
  const api = createApiClient();
  await api.getSession();
  const loadDevices = vi.fn(async () => {});
  const auth: AuthValue = {
    status: 'signedIn',
    session,
    devices: { status: 'ready', items: [] },
    api,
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
    loadDevices,
  };
  render(
    <MemoryRouter initialEntries={['/settings/devices']}>
      <AuthContext.Provider value={auth}>
        <Shell />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
  return { loadDevices };
}

function backend() {
  const b = createBackend();
  b.on('GET /devices', json(fx.devicesOne));
  b.on('GET /api/device-management/v1/capabilities', json({ code: 'not_found', message: 'x', request_id: 'r', retryable: false }, 404));
  return b;
}

afterEach(() => vi.unstubAllGlobals());

describe('Device assignment offers', () => {
  it('lists open offers with device, offerer and expiry when the capability is available', async () => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))));
    await setup(b, { assignment_offers: 'available' });
    const row = await screen.findByRole('listitem', { name: 'Offer for North companion one (synthetic)' });
    expect(within(row).getByText(/Offered by Olga \(synthetic\)/)).toBeInTheDocument();
    expect(within(row).getByText('(Companion)')).toBeInTheDocument();
    expect(row.querySelector('time')).toHaveAttribute('datetime', '2030-01-08T00:00:00Z');
  });

  it.each(['unavailable', 'forbidden'])('shows nothing and asks for nothing when the capability is %s', async (state) => {
    const b = backend();
    await setup(b, { assignment_offers: state });
    await screen.findByRole('heading', { name: 'Your devices' });
    expect(screen.queryByText('Device offers')).not.toBeInTheDocument();
    expect(b.count('GET /assignment-offers')).toBe(0);
  });

  it('shows nothing when there is no open offer', async () => {
    const b = backend();
    b.on('GET /assignment-offers', json(list()));
    await setup(b, { assignment_offers: 'available' });
    await waitFor(() => expect(b.count('GET /assignment-offers')).toBe(1));
    expect(screen.queryByText('Device offers')).not.toBeInTheDocument();
  });

  it('accepts after a confirm step, sends CSRF and an Idempotency-Key, and refreshes the devices', async () => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))), json(list()));
    b.on('POST /assignment-offers/o1/accept', json(offer('o1', 'North companion one (synthetic)', { state: 'accepted' })));
    const { loadDevices } = await setup(b, { assignment_offers: 'available' });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(b.count('POST /assignment-offers/o1/accept')).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Confirm accept' }));
    const [call] = b.callsTo('POST /assignment-offers/o1/accept');
    expect(call!.headers.get('X-CSRF-Token')).toBe(fx.session.csrf_token);
    expect(call!.headers.get('Idempotency-Key')).toMatch(/^offer-/);
    await screen.findByText('North companion one (synthetic) is now assigned to you.');
    expect(loadDevices).toHaveBeenCalled();
    expect(screen.queryByText('Device offers')).not.toBeInTheDocument();
  });

  it('declines without a confirm step, with CSRF and an Idempotency-Key, and does not refresh devices', async () => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))), json(list()));
    b.on('POST /assignment-offers/o1/decline', json(offer('o1', 'x', { state: 'declined' })));
    const { loadDevices } = await setup(b, { assignment_offers: 'available' });
    const decline = await screen.findByRole('button', { name: 'Decline' });
    loadDevices.mockClear();
    await userEvent.setup().click(decline);
    const [call] = b.callsTo('POST /assignment-offers/o1/decline');
    expect(call!.headers.get('X-CSRF-Token')).toBe(fx.session.csrf_token);
    expect(call!.headers.get('Idempotency-Key')).toMatch(/^offer-/);
    await screen.findByText('You declined the offer for North companion one (synthetic).');
    expect(loadDevices).not.toHaveBeenCalled();
  });

  it.each([
    ['offer_expired', 'This offer has expired.'],
    ['offer_answered', 'This offer has already been answered.'],
    ['offer_withdrawn', 'The offer was withdrawn.'],
    ['not_found', 'This offer is no longer available.'],
  ])('maps %s to a plain sentence and does not refresh devices', async (code, text) => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))));
    b.on('POST /assignment-offers/o1/accept', err(code === 'not_found' ? 404 : 409, code));
    const { loadDevices } = await setup(b, { assignment_offers: 'available' });
    const user = userEvent.setup();
    const accept = await screen.findByRole('button', { name: 'Accept' });
    loadDevices.mockClear();
    await user.click(accept);
    await user.click(screen.getByRole('button', { name: 'Confirm accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(loadDevices).not.toHaveBeenCalled();
  });

  it.each([
    ['offer_authority_lost', 'The sender can no longer assign this device. You can only decline the offer.'],
    ['device_assigned', 'This device is now assigned to another account.'],
    ['user_not_in_fleet', 'You are no longer a member of the fleet this device belongs to. You can only decline the offer.'],
  ])('on %s keeps the offer with a decline only', async (code, text) => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))));
    b.on('POST /assignment-offers/o1/accept', err(409, code));
    await setup(b, { assignment_offers: 'available' });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Confirm accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
  });

  it.each([
    ['assignment_limit', 'You already have five devices, the most one account can have. Give one back before you accept this one.'],
    ['device_busy', 'This device is being updated. Accept the offer again when the update has ended.'],
  ])('on %s keeps the offer, does not repeat the accept by itself, and lets the person accept again', async (code, text) => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'North companion one (synthetic)'))));
    b.on('POST /assignment-offers/o1/accept', err(409, code));
    await setup(b, { assignment_offers: 'available' });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Confirm accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(b.count('POST /assignment-offers/o1/accept')).toBe(1);
    expect(b.count('GET /assignment-offers')).toBe(1);
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Confirm accept' }));
    await waitFor(() => expect(b.count('POST /assignment-offers/o1/accept')).toBe(2));
  });

  it('does not show another account\'s offer: a 404 on the list shows nothing', async () => {
    const b = backend();
    b.on('GET /assignment-offers', err(404, 'not_found'));
    await setup(b, { assignment_offers: 'available' });
    await waitFor(() => expect(b.count('GET /assignment-offers')).toBe(1));
    expect(screen.queryByText('Device offers')).not.toBeInTheDocument();
  });

  it('lists only pending offers', async () => {
    const b = backend();
    b.on('GET /assignment-offers', json(list(offer('o1', 'Gone one', { state: 'expired' }), offer('o2', 'Open one'))));
    await setup(b, { assignment_offers: 'available' });
    await screen.findByRole('listitem', { name: 'Offer for Open one' });
    expect(screen.queryByRole('listitem', { name: 'Offer for Gone one' })).not.toBeInTheDocument();
  });
});
