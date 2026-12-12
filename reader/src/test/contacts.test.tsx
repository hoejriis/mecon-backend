import { StrictMode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { AuthProvider } from '../auth/AuthContext';
import type { Capabilities, Contact, ContactWrite, DeviceWrite, Identity } from '../api/types';
import { FOLLOW_EVERY_MS, FOLLOW_FOR_MS } from '../writes/deviceWrites';
import { createBackend, fx, json, sessionWith, type Backend } from './backend';
import { identities, page } from './m2';

let b: Backend;
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const CSRF = (fx.session as { csrf_token: string }).csrf_token;
const CONTACTS_GET = 'GET /contacts?limit=200';

const bob: Contact = {
  id: 'contact_demo_0001', display_name: 'Demo Peer', public_key_prefix: 'a1a1a1', kind: 'companion',
  favourite: false, label: null, revision: 2, last_heard_at: '2030-01-15T09:58:00Z',
};
const older: Contact = {
  id: 'contact_demo_0003', display_name: 'Older Peer', public_key_prefix: 'b2b2b2', kind: 'companion',
  favourite: true, label: 'My old friend', revision: 5, last_heard_at: null,
};
const second: Identity = { id: 'ident_demo_0004', display_name: 'Second Companion', public_key_prefix: 'c4c4c4', device_id: 'dev_demo_0004', can_send: true };
/** A receive-only delegate on a device: it may not use the Companion, so it is never offered. */
const delegate: Identity = { id: 'ident_demo_0005', display_name: 'Delegated identity', public_key_prefix: 'c5c5c5', device_id: 'dev_demo_0004', can_send: false };

function deviceWrite(over: Partial<DeviceWrite> = {}): DeviceWrite {
  return {
    id: 'dwr_demo_0001', kind: 'contact_add', identity_id: 'ident_demo_0001', target: { kind: 'contact', id: bob.id },
    status: 'queued', detail: null, slot: null, created_at: '2030-01-15T10:00:00Z', updated_at: '2030-01-15T10:00:00Z', ...over,
  };
}
const contactWrite = (over: Partial<DeviceWrite> = {}, contact: Contact | null = bob): ContactWrite => ({ contact, device_write: deviceWrite(over) });

function routes(over: { writes?: Capabilities['contact_channel_writes']; idents?: Identity[] } = {}) {
  b.on('GET /session', json(sessionWith({ messaging: 'available', send: 'available', events: 'unavailable', contact_channel_writes: over.writes ?? 'available' })));
  b.on(CONTACTS_GET, json(page([bob, older])));
  // ident_demo_0002 has no device and 0003 only receives: neither is offered for a write.
  b.on('GET /identities', json(page(over.idents ?? identities)));
}

function mount(strict = false) {
  const tree = (
    <MemoryRouter initialEntries={['/chats/contacts']}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const writeCalls = () => b.calls.filter((c) => c.api && c.method !== 'GET');
const rowOf = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement;
const patches = (id: string) => b.callsTo(`PATCH /contacts/${id}`).map((c) => JSON.parse(c.body!) as Record<string, unknown>);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  b = createBackend();
  vi.stubGlobal('fetch', b.fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Contacts page without the writes', () => {
  it.each(['unavailable', 'forbidden', undefined] as const)('lists contacts but offers no write control when contact_channel_writes is %s', async (state) => {
    routes({ writes: state });
    if (state === undefined) {
      const s = sessionWith({ messaging: 'available', send: 'available', events: 'unavailable' });
      delete (s.capabilities as Partial<Capabilities>).contact_channel_writes;
      b.on('GET /session', json(s));
    }
    mount();
    expect(await screen.findByText('Demo Peer')).toBeInTheDocument();
    // The label is the caller's own name for the contact; the advertised name is secondary.
    expect(screen.getByText('My old friend')).toBeInTheDocument();
    expect(screen.getByText(/Advertises as Older Peer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Favourite/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add contact' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Add a contact' })).not.toBeInTheDocument();
    expect(writeCalls()).toEqual([]);
    expect(b.calls.filter((c) => c.path.startsWith('/device-writes'))).toEqual([]);
  });

  it('says contacts are not available when messaging is not', async () => {
    b.on('GET /session', json(sessionWith({ messaging: 'unavailable', contact_channel_writes: 'available' })));
    mount();
    expect(await screen.findByText('Contacts are not available')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add contact' })).not.toBeInTheDocument();
    expect(b.calls.filter((c) => c.api && c.path !== '/session')).toEqual([]);
  });
});

describe('favourite and label', () => {
  it('favourite and label PATCHes carry expected_revision and CSRF; Clear label sends null', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await rowOf('Demo Peer');
    const star = within(row).getByRole('button', { name: 'Favourite Demo Peer' });
    expect(star).toHaveAttribute('aria-pressed', 'false');
    b.on(`PATCH /contacts/${bob.id}`, json({ ...bob, favourite: true, revision: 3 }), json({ ...bob, favourite: true, label: 'Bobby', revision: 4 }));
    await user.click(star);
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Favourite Demo Peer' })).toHaveAttribute('aria-pressed', 'true'));
    expect(patches(bob.id)[0]).toEqual({ favourite: true, expected_revision: 2 });
    expect(b.callsTo(`PATCH /contacts/${bob.id}`)[0]!.headers.get('X-CSRF-Token')).toBe(CSRF);

    await user.click(within(row).getByRole('button', { name: 'Rename' }));
    const input = within(row).getByLabelText('Your label for Demo Peer');
    // Empty after trimming is never sent.
    await user.type(input, '   ');
    expect(within(row).getByRole('button', { name: 'Save label' })).toBeDisabled();
    await user.clear(input);
    await user.type(input, '  Bobby ');
    await user.click(within(row).getByRole('button', { name: 'Save label' }));
    expect(await screen.findByText('Bobby')).toBeInTheDocument();
    // The revision is the one the PATCH answer carried, not the stale list's.
    expect(patches(bob.id)[1]).toEqual({ label: 'Bobby', expected_revision: 3 });
    expect(screen.getByText(/Advertises as Demo Peer/)).toBeInTheDocument();

    const oldRow = await rowOf('My old friend');
    b.on(`PATCH /contacts/${older.id}`, json({ ...older, label: null, revision: 6 }));
    await user.click(within(oldRow).getByRole('button', { name: 'Rename' }));
    await user.click(within(oldRow).getByRole('button', { name: 'Clear label' }));
    expect(await screen.findByText('Older Peer')).toBeInTheDocument();
    expect(patches(older.id)).toEqual([{ label: null, expected_revision: 5 }]);
    // Nothing went to a device.
    expect(b.calls.filter((c) => c.method === 'POST' || c.method === 'DELETE')).toEqual([]);
  });

  it('a label over 64 UTF-8 bytes is not sent', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await rowOf('Demo Peer');
    await user.click(within(row).getByRole('button', { name: 'Rename' }));
    // 22 three-byte characters: 22 characters, 66 bytes.
    await user.type(within(row).getByLabelText('Your label for Demo Peer'), '€'.repeat(22));
    expect(within(row).getByText('A label is at most 64 bytes.')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Save label' })).toBeDisabled();
    expect(writeCalls()).toEqual([]);
  });

  it('a revision_conflict shows the contract message and reads the list again', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await rowOf('Demo Peer');
    const before = b.count(CONTACTS_GET);
    b.on(`PATCH /contacts/${bob.id}`, json({ code: 'revision_conflict', message: 'The contact changed since you read it.', request_id: 'r', retryable: false }, 409));
    b.on(CONTACTS_GET, json(page([{ ...bob, label: 'Set elsewhere', revision: 3 }, older])));
    await user.click(within(row).getByRole('button', { name: 'Favourite Demo Peer' }));
    expect(await screen.findByTestId('contact-refused')).toHaveTextContent('Not saved: The contact changed since you read it.');
    await waitFor(() => expect(b.count(CONTACTS_GET)).toBe(before + 1));
    expect(await screen.findByText('Set elsewhere')).toBeInTheDocument();
    expect(b.count(`PATCH /contacts/${bob.id}`)).toBe(1);
  });
});

describe('add a contact', () => {
  it('adds with a fresh Idempotency-Key, shows queued, follows it, then applied', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    // One writable identity: used as it is, named.
    expect(screen.getByText('Companion: Demo Companion')).toBeInTheDocument();
    b.on('POST /contacts', json(contactWrite(), 201));
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()), json(deviceWrite({ status: 'applied' })));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    expect(screen.getByText(/waits until the Companion is online/)).toBeInTheDocument();
    const [post] = b.callsTo('POST /contacts');
    expect(JSON.parse(post!.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'contact', contact_id: bob.id } });
    expect(post!.headers.get('X-CSRF-Token')).toBe(CSRF);
    const key1 = post!.headers.get('Idempotency-Key');
    expect(key1).toMatch(/^[0-9a-f-]{36}$/);

    await tick(FOLLOW_EVERY_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(2);
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(2);

    // A second action is a second key; a public key is sent trimmed and lower-cased.
    b.on('POST /contacts', json(contactWrite({ id: 'dwr_demo_0002', status: 'applied' }), 201));
    await user.click(screen.getByRole('radio', { name: 'Public key' }));
    await user.type(screen.getByLabelText('Public key (64 hex digits)'), ` ${'AB'.repeat(32)} `);
    await user.type(screen.getByLabelText('Name'), 'Keyed Node');
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await waitFor(() => expect(b.count('POST /contacts')).toBe(2));
    const second = b.callsTo('POST /contacts')[1]!;
    expect(second.headers.get('Idempotency-Key')).not.toBe(key1);
    expect(JSON.parse(second.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'public_key', public_key: 'ab'.repeat(32), name: 'Keyed Node' } });
  });

  it('a queued add that is then applied reads the contacts list again once, not once per step (Issue #532)', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    await tick(FOLLOW_EVERY_MS);
    const before = b.count(CONTACTS_GET);
    expect(before).toBeGreaterThan(0);
    b.on('POST /contacts', json(contactWrite(), 201));
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()), json(deviceWrite({ status: 'applied' })));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText('Queued')).toBeInTheDocument();
    // Accepted as queued: nothing the list shows has changed yet, so it is not read again.
    await tick(100);
    expect(b.count(CONTACTS_GET)).toBe(before);
    await tick(FOLLOW_EVERY_MS * 2);
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count(CONTACTS_GET)).toBe(before + 1);
  });

  it('an add applied at once reads the contacts list again exactly once (Issue #532)', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    await tick(FOLLOW_EVERY_MS);
    const before = b.count(CONTACTS_GET);
    b.on('POST /contacts', json(contactWrite({ status: 'applied' }), 201));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count(CONTACTS_GET)).toBe(before + 1);
  });

  it('a link is sent as pasted, trimmed only; a failed write shows its detail', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json(contactWrite({ status: 'failed', detail: 'device_full: Demo Peer' }), 201));
    await user.click(screen.getByRole('radio', { name: 'Contact link' }));
    const link = 'mecon-contact:v1?key=' + 'cd'.repeat(32) + '&name=Odd%20Name&kind=repeater';
    await user.type(screen.getByLabelText('Paste the link'), `  ${link}  `);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText('Failed on the Companion')).toBeInTheDocument();
    expect(screen.getByText(/device_full: Demo Peer/)).toBeInTheDocument();
    expect(JSON.parse(b.callsTo('POST /contacts')[0]!.body!)).toEqual({ identity_id: 'ident_demo_0001', source: { kind: 'link', link } });
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(0);
  });

  it('a refusal shows the contract message and is never resent', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json({ code: 'invalid_link', message: 'That is not a contact link.', request_id: 'r', retryable: false }, 422));
    await user.click(screen.getByRole('radio', { name: 'Contact link' }));
    await user.type(screen.getByLabelText('Paste the link'), 'mecon-contact:v2?x=1');
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText(/That is not a contact link\./)).toBeInTheDocument();
    await tick(FOLLOW_FOR_MS);
    expect(b.count('POST /contacts')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });

  it('an unknown outcome waits for the user; Check again resends the same key and body', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on(
      'POST /contacts',
      () => {
        throw new TypeError('Failed to fetch');
      },
      json(contactWrite({ status: 'applied' }), 200),
    );
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(await screen.findByText('Outcome unknown')).toBeInTheDocument();
    // Never retried on its own.
    await tick(FOLLOW_FOR_MS);
    expect(b.count('POST /contacts')).toBe(1);
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    const posts = b.callsTo('POST /contacts');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.headers.get('Idempotency-Key')).toBe(posts[0]!.headers.get('Idempotency-Key'));
    expect(posts[1]!.body).toBe(posts[0]!.body);
  });

  it('with several Companions the user must pick one; nothing is chosen for them', async () => {
    routes({ idents: [...identities, delegate, second] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    const picker = screen.getByLabelText('Add to the Companion of');
    expect(picker).toHaveValue('');
    // Only identities with a device that may be used are offered.
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Choose a Companion',
      'Demo Companion (a1b2c3)',
      'Second Companion (c4c4c4)',
    ]);
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    expect(screen.getByRole('button', { name: 'Add contact' })).toBeDisabled();
    b.on('POST /contacts', json(contactWrite({ status: 'applied', identity_id: second.id }), 201));
    await user.selectOptions(picker, second.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await waitFor(() => expect(b.count('POST /contacts')).toBe(1));
    expect(JSON.parse(b.callsTo('POST /contacts')[0]!.body!)).toMatchObject({ identity_id: second.id });
  });
});

describe('following a queued write', () => {
  it('is bounded: it stops after the limit and offers Look again, which reads once more', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json(contactWrite(), 201));
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await screen.findByText('Queued');
    await tick(FOLLOW_FOR_MS + FOLLOW_EVERY_MS);
    expect(await screen.findByRole('button', { name: 'Look again' })).toBeInTheDocument();
    const reads = b.count('GET /device-writes/dwr_demo_0001');
    expect(reads).toBeGreaterThanOrEqual(FOLLOW_FOR_MS / FOLLOW_EVERY_MS - 1);
    expect(reads).toBeLessThanOrEqual(FOLLOW_FOR_MS / FOLLOW_EVERY_MS + 1);
    await tick(FOLLOW_FOR_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(reads);
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite({ status: 'applied' })));
    await user.click(screen.getByRole('button', { name: 'Look again' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(reads + 1);
    expect(b.count('POST /contacts')).toBe(1);
  });

  it('stops when the page is left', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json(contactWrite(), 201));
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await screen.findByText('Queued');
    await tick(FOLLOW_EVERY_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
    view.unmount();
    await tick(FOLLOW_FOR_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
  });

  it('an answer that arrives after unmount schedules no further read', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = mount();
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json(contactWrite(), 201));
    let answer!: (r: Response) => void;
    b.on('GET /device-writes/dwr_demo_0001', () => new Promise<Response>((r) => (answer = r)) as unknown as Response);
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await screen.findByText('Queued');
    await tick(FOLLOW_EVERY_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
    view.unmount();
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()));
    answer(new Response(JSON.stringify(deviceWrite()), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await tick(FOLLOW_EVERY_MS * 5);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
  });

  it('completes under StrictMode: one read per interval, then applied', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount(true);
    await screen.findByRole('heading', { name: 'Add a contact' });
    b.on('POST /contacts', json(contactWrite(), 201));
    b.on('GET /device-writes/dwr_demo_0001', json(deviceWrite()), json(deviceWrite({ status: 'applied' })));
    await user.selectOptions(screen.getByLabelText('Contact'), bob.id);
    await user.click(screen.getByRole('button', { name: 'Add contact' }));
    await screen.findByText('Queued');
    expect(b.count('POST /contacts')).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(1);
    await tick(FOLLOW_EVERY_MS);
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(2);
    await tick(FOLLOW_EVERY_MS * 3);
    expect(b.count('GET /device-writes/dwr_demo_0001')).toBe(2);
  });
});

describe('remove a contact', () => {
  it('asks which Companion, names it in the confirmation, and DELETEs from that one only', async () => {
    routes({ idents: [...identities, delegate, second] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await rowOf('Demo Peer');
    await user.click(within(row).getByRole('button', { name: 'Remove' }));
    const confirm = within(row).getByRole('group', { name: 'Confirm removing Demo Peer' });
    // No Companion chosen for the user, and nothing sent yet.
    expect(within(confirm).getByLabelText('Remove from the Companion of')).toHaveValue('');
    expect(within(confirm).getByRole('button', { name: 'Remove' })).toBeDisabled();
    expect(writeCalls()).toEqual([]);
    await user.selectOptions(within(confirm).getByLabelText('Remove from the Companion of'), second.id);
    expect(within(confirm).getByText(/Remove Demo Peer from the Companion of Second Companion\?/)).toBeInTheDocument();
    const key = `DELETE /contacts/${bob.id}?identity_id=${second.id}`;
    b.on(key, json(contactWrite({ kind: 'contact_remove', identity_id: second.id, status: 'applied' }, null), 201));
    await user.click(within(confirm).getByRole('button', { name: 'Remove from Second Companion' }));
    expect(await screen.findByText('Applied on the Companion.')).toBeInTheDocument();
    const [del] = b.callsTo(key);
    expect(del!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(del!.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(writeCalls()).toHaveLength(1);
    expect(screen.getByText('Remove Demo Peer from Second Companion')).toBeInTheDocument();
  });

  it('Cancel sends nothing; 409 not_held shows the contract message', async () => {
    routes();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mount();
    const row = await rowOf('Demo Peer');
    await user.click(within(row).getByRole('button', { name: 'Remove' }));
    await user.click(within(row).getByRole('button', { name: 'Cancel' }));
    expect(writeCalls()).toEqual([]);
    await user.click(within(row).getByRole('button', { name: 'Remove' }));
    // One writable identity: named in the confirmation without a picker.
    expect(within(row).getByText(/Remove Demo Peer from the Companion of Demo Companion\?/)).toBeInTheDocument();
    b.on(`DELETE /contacts/${bob.id}?identity_id=ident_demo_0001`, json({ code: 'not_held', message: 'That Companion does not hold the contact.', request_id: 'r', retryable: false }, 409));
    await user.click(within(row).getByRole('button', { name: 'Remove from Demo Companion' }));
    expect(await screen.findByText(/That Companion does not hold the contact\./)).toBeInTheDocument();
    expect(writeCalls()).toHaveLength(1);
  });
});
