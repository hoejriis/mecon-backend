import { ApiError, CapabilityError, createApiClient } from './client';
import { createBackend, empty, json, sessionWith } from '../test/backend';
import pushKey from '../../../contracts/reader-api/v1/fixtures/push-key.json';
import pushSubscription from '../../../contracts/reader-api/v1/fixtures/push-subscription.json';

// The Web Push calls of the API client: gated on the capability, and every write carries the CSRF token with its own
// method (DELETE and PATCH are not sent as POST).
async function client(webPush: 'available' | 'unavailable' = 'available') {
  const b = createBackend();
  b.on('GET /session', json(sessionWith({ web_push: webPush })));
  const c = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch });
  await c.getSession();
  return { b, c };
}

describe('api client: Web Push', () => {
  it('refuses every push call without a request unless the capability is available', async () => {
    const { b, c } = await client('unavailable');
    for (const call of [() => c.getPushKey(), () => c.listPushSubscriptions(), () => c.getPushPreferences(), () => c.deletePushSubscription('x'), () => c.testPushSubscription('x'), () => c.updatePushPreferences({ direct: true })]) {
      await expect(call()).rejects.toBeInstanceOf(CapabilityError);
    }
    expect(b.calls.filter((x) => x.path.startsWith('/push'))).toHaveLength(0);
  });

  it('reads the key and registers a subscription with the CSRF token', async () => {
    const { b, c } = await client();
    b.on('GET /push/key', json(pushKey));
    b.on('POST /push/subscriptions', json(pushSubscription, 201));
    expect((await c.getPushKey()).key_id).toBe(pushKey.key_id);
    const body = { endpoint: 'https://push.example.test/send/1', keys: { p256dh: 'BHNjNJgPWxZTziLOOZ0f2tinUnw0cYcR7mIY5-LAAhHwzu08Pd8tdalBcTFF7-YJvL2UprYsK_ALGrYbwOrW0Gk', auth: 'S'.repeat(22) }, expiration_time: null, key_id: pushKey.key_id };
    expect((await c.createPushSubscription(body)).id).toBe(pushSubscription.id);
    const [post] = b.callsTo('POST /push/subscriptions');
    expect(post!.headers.get('X-CSRF-Token')).toBeTruthy();
    expect(JSON.parse(post!.body!)).toEqual(body);
  });

  it('unsubscribes with DELETE and the CSRF token; an already-gone subscription is not an error', async () => {
    const { b, c } = await client();
    b.on('DELETE /push/subscriptions/psub%2F1', empty(204), json({ code: 'not_found', message: 'x', request_id: 'r', retryable: false }, 404));
    await c.deletePushSubscription('psub/1');
    await c.deletePushSubscription('psub/1');
    const calls = b.callsTo('DELETE /push/subscriptions/psub%2F1');
    expect(calls).toHaveLength(2);
    expect(calls.every((x) => x.headers.get('X-CSRF-Token'))).toBe(true);
    b.on('DELETE /push/subscriptions/psub_2', json({ code: 'forbidden', message: 'x', request_id: 'r', retryable: false }, 403));
    await expect(c.deletePushSubscription('psub_2')).rejects.toBeInstanceOf(ApiError);
  });

  it('changes the preferences with PATCH and the CSRF token, and sends a test push with POST', async () => {
    const { b, c } = await client();
    const prefs = { direct: true, channels: true, muted_conversation_ids: [], revision: 1 };
    b.on('PATCH /push/preferences', json(prefs));
    b.on('POST /push/subscriptions/psub_1/test', json({ subscription_id: 'psub_1', accepted_at: '2030-01-01T00:00:00Z' }, 202));
    expect(await c.updatePushPreferences({ channels: true, expected_revision: 0 })).toEqual(prefs);
    await c.testPushSubscription('psub_1');
    expect(b.callsTo('PATCH /push/preferences')[0]!.headers.get('X-CSRF-Token')).toBeTruthy();
    expect(b.callsTo('POST /push/subscriptions/psub_1/test')[0]!.headers.get('X-CSRF-Token')).toBeTruthy();
    b.on('POST /push/subscriptions/psub_1/test', () => new Response(JSON.stringify({ code: 'throttled', message: 'x', request_id: 'r', retryable: true }), { status: 429, headers: { 'Retry-After': '30' } }));
    await expect(c.testPushSubscription('psub_1')).rejects.toMatchObject({ status: 429, retryAfterMs: 30000 });
  });
});
