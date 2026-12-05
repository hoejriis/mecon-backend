import { act, renderHook, waitFor } from '@testing-library/react';
import { AmbiguousSendError, ApiError } from '../api/client';
import type { DeviceWrite } from '../api/types';
import { useDeviceWrites } from './deviceWrites';

const SECRET = '9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f';
type Req = { key: string };
const applied: DeviceWrite = {
  id: 'dwr_demo_0001', kind: 'channel_add', identity_id: 'ident_demo_0001', target: { kind: 'channel', id: 'chan_demo_0002' },
  status: 'applied', detail: null, slot: 2, created_at: '2030-01-15T10:00:00Z', updated_at: '2030-01-15T10:00:00Z',
};

function setup(send: (req: Req, key: string) => Promise<DeviceWrite>) {
  const reload = vi.fn();
  const view = renderHook(() => useDeviceWrites<Req>(send, reload));
  act(() => view.result.current.start({ key: SECRET }, 'Add private channel Pals'));
  return { view, reload };
}

describe('useDeviceWrites keeps a request only while Check again may need it', () => {
  it('drops it once the write is accepted', async () => {
    const { view, reload } = setup(async () => applied);
    await waitFor(() => expect(view.result.current.records[0]!.phase).toBe('accepted'));
    expect(view.result.current.records[0]!.req).toBeNull();
    expect(JSON.stringify(view.result.current.records)).not.toContain(SECRET);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('drops it once the write is refused', async () => {
    const { view } = setup(async () => {
      throw new ApiError(409, { code: 'already_member', message: 'Already there.' }, 'x');
    });
    await waitFor(() => expect(view.result.current.records[0]!.phase).toBe('refused'));
    expect(view.result.current.records[0]!.req).toBeNull();
    expect(view.result.current.records[0]!.refusal).toBe('Already there.');
  });

  it('keeps it while the outcome is unknown, and Check again sends it under the same key', async () => {
    const send = vi.fn<(req: Req, key: string) => Promise<DeviceWrite>>();
    send.mockRejectedValueOnce(new AmbiguousSendError(new TypeError('Failed to fetch'))).mockResolvedValueOnce(applied);
    const { view } = setup(send);
    await waitFor(() => expect(view.result.current.records[0]!.phase).toBe('unknown'));
    expect(view.result.current.records[0]!.req).toEqual({ key: SECRET });
    act(() => view.result.current.checkAgain(view.result.current.records[0]!));
    await waitFor(() => expect(view.result.current.records[0]!.phase).toBe('accepted'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(view.result.current.records[0]!.req).toBeNull();
  });
});
