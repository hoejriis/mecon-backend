import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import type { PushPreferences, PushSubscriptionRecord } from '../api/types';
import { browserPushEnv, disablePush, enablePush, pushSupport, type PushEnv } from './webPush';

type Loaded = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; current: PushSubscriptionRecord | null; prefs: PushPreferences };

/** Settings panel: notifications for new messages on this device (Web Push), and what is notified. */
export function PushSettings({ env: given }: { env?: PushEnv }) {
  const { session, api } = useAuth();
  const env = useMemo(() => given ?? browserPushEnv(), [given]);
  const [state, setState] = useState<Loaded>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const available = session?.capabilities.web_push === 'available';

  const [tick, setTick] = useState(0); // bumped after every change, to read the settings again

  useEffect(() => {
    if (!available) return;
    let live = true;
    Promise.all([api.listPushSubscriptions(), api.getPushPreferences()]).then(
      ([subs, prefs]) => {
        if (live) setState({ status: 'ready', current: subs.items.find((s) => s.current) ?? null, prefs });
      },
      () => {
        if (live) setState({ status: 'error', message: 'Could not load the notification settings.' });
      },
    );
    return () => {
      live = false;
    };
  }, [available, api, tick]);

  if (!session || !available) return null;
  const support = pushSupport(env);

  const run = async (what: () => Promise<string | null>) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg(await what());
    } catch (e) {
      setMsg(e instanceof ApiError ? (e.status === 429 ? 'Too many test notifications. Try again shortly.' : 'The server refused the change.') : e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  };

  const setPref = (body: { direct?: boolean; channels?: boolean }) =>
    run(async () => {
      if (state.status !== 'ready') return null;
      await api.updatePushPreferences({ ...body, expected_revision: state.prefs.revision });
      return null;
    });

  return (
    <section aria-labelledby="push-h" className="push-settings">
      <h2 id="push-h">Notifications</h2>
      {support === 'needs-install' ? (
        <p className="state-body">On iPhone and iPad, notifications work only when the Reader is added to the home screen (Share, then Add to Home Screen), and opened from there.</p>
      ) : support === 'unsupported' ? (
        <p className="state-body">Notifications are not available in this browser.</p>
      ) : support === 'denied' ? (
        <p className="state-body">Notifications are blocked for this site. Allow them in the browser&apos;s site settings, then come back here.</p>
      ) : null}
      {state.status === 'loading' ? (
        <p className="state-body">Loading…</p>
      ) : state.status === 'error' ? (
        <p className="notice" role="alert">{state.message}</p>
      ) : (
        <>
          {support === 'supported' && (
            <>
              <p className="state-body">
                {state.current
                  ? 'This device is notified of new messages. A notification shows the sender and the message text; the browser maker’s push service carries it encrypted and cannot read it.'
                  : 'Get a notification on this device when a new message arrives. It shows the sender and the message text.'}
              </p>
              {state.current ? (
                <>
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(async () => (await disablePush(api, env), 'Notifications are off on this device.'))}>
                    Turn off on this device
                  </button>
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void run(async () => (await api.testPushSubscription(state.current!.id), 'A test notification is on its way.'))}>
                    Send a test notification
                  </button>
                </>
              ) : (
                <button type="button" className="btn" disabled={busy} onClick={() => void run(async () => (await enablePush(api, env), 'Notifications are on for this device.'))}>
                  Turn on notifications
                </button>
              )}
            </>
          )}
          {/* The preferences are the account's, for all its devices, so they are shown even where this browser cannot be notified. */}
          <fieldset className="push-prefs" disabled={busy}>
            <legend>Notify me of (all your devices)</legend>
            <label>
              <input type="checkbox" checked={state.prefs.direct} onChange={(e) => void setPref({ direct: e.target.checked })} /> Direct messages
            </label>
            <label>
              <input type="checkbox" checked={state.prefs.channels} onChange={(e) => void setPref({ channels: e.target.checked })} /> Channel messages
            </label>
            {state.prefs.muted_conversation_ids.length > 0 && (
              <p className="state-body">{state.prefs.muted_conversation_ids.length} muted conversation(s) are never notified.</p>
            )}
          </fieldset>
        </>
      )}
      {msg && (
        <p className="notice" role="status">
          {msg}
        </p>
      )}
    </section>
  );
}
