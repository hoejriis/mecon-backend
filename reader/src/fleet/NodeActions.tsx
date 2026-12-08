import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { newAdminIdempotencyKey, type AdminActionResult, type AdminApiClient, type AdminCapabilities, type AdminNode, type AdminPreview } from '../api/adminApi';
import { Unavailable } from '../components/States';
import { formatBackendTime } from './inventory';
import {
  ACTION_BUTTON,
  ACTION_LABEL,
  ACTION_POLL_LIMIT_MS,
  ACTION_POLL_MS,
  actionFailure,
  followOutcome,
  nodeActionOffers,
  resultText,
  type ActionFailure,
  type NodeAction,
} from './nodeActionRules';

/*
 * The actions on one node of the Infrastructure group. An action that is not destructive is one
 * confirmation, then one request under one Idempotency-Key. A destructive one is a preview that
 * writes nothing, the preview's details, an explicit confirmation, then one apply with the
 * confirmation token under one key. A stale or lapsed preview is shown as stale and a fresh one is
 * offered; nothing is ever applied on its own. An unknown outcome is checked again with the same
 * key. `requested` is not done: it is followed on the node, for a bounded time, and the follow
 * stops when the page is left. Nothing here touches the device fleet.
 */

type Flow =
  | { s: 'idle' }
  /** A direct action waits for its one confirmation. */
  | { s: 'confirming'; action: NodeAction }
  | { s: 'previewing'; action: NodeAction }
  | { s: 'preview'; action: NodeAction; preview: AdminPreview; receivedAt: number }
  | { s: 'sending'; action: NodeAction; preview: AdminPreview | null; key: string }
  /** The outcome is not known: the same key again is the first answer, never a second change. */
  | { s: 'unknown'; action: NodeAction; preview: AdminPreview | null; key: string }
  | { s: 'failed'; action: NodeAction; step: 'preview' | 'apply'; failure: ActionFailure }
  | { s: 'done'; action: NodeAction; result: AdminActionResult; checked: boolean; follow: Follow; runId: number };

type Follow = 'none' | 'polling' | 'succeeded' | 'failed' | 'gave_up';

const nameOf = (n: AdminNode) => `${n.label} (${n.id})`;

function effectLines(p: AdminPreview): string[] {
  const e = p.effects;
  const out: string[] = [];
  if (e.interrupts) out.push('It interrupts the node: what it serves is interrupted.');
  if (e.invalidates_credential) out.push('It invalidates the current transport credential: the node cannot connect with it again.');
  if (e.unregisters) out.push('It takes the node out of the inventory.');
  if (e.sessions_revoked) out.push('Sessions end at once.');
  if (e.devices_unassigned) out.push(`Devices unassigned: ${e.devices_unassigned.length === 0 ? 'none' : e.devices_unassigned.join(', ')}.`);
  if (e.retention_days !== undefined) out.push(`Data is kept ${e.retention_days} days.`);
  if (e.admin_after !== undefined) out.push(`Instance Admin afterwards: ${e.admin_after ? 'yes' : 'no'}.`);
  if (e.marker_kept_days !== undefined) out.push(`A marker is kept ${e.marker_kept_days} days.`);
  return out;
}

export function NodeActionControls({
  node,
  caps,
  admin,
  online,
  onChanged,
}: {
  node: AdminNode;
  caps: AdminCapabilities;
  admin: AdminApiClient;
  online: boolean;
  /** The infrastructure reads (not the devices') are read again after an action went through. */
  onChanged: (action: NodeAction) => void;
}) {
  const [flow, setFlow] = useState<Flow>({ s: 'idle' });
  const alive = useRef(true);
  const inFlight = useRef(false);
  const runs = useRef(0);
  /** What the node showed as its last action before the request: a later state is the request's. */
  const beforeAction = useRef<AdminNode['last_action']>(node.last_action);
  const changed = useRef(onChanged);
  useEffect(() => {
    changed.current = onChanged;
  }, [onChanged]);
  const ttlMs = caps.limits.preview_ttl_s * 1000;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const offers = nodeActionOffers(node, caps);
  const busy = flow.s !== 'idle';

  // A preview lapses on its own: it is shown as stale, never applied.
  const previewAt = flow.s === 'preview' ? flow.receivedAt : null;
  useEffect(() => {
    if (previewAt === null) return;
    const t = setTimeout(() => {
      setFlow((f) =>
        f.s === 'preview' && f.receivedAt === previewAt
          ? { s: 'failed', action: f.action, step: 'apply', failure: { kind: 'stale', code: 'preview_expired', message: 'the preview lapsed', requestId: null } }
          : f,
      );
    }, Math.max(0, ttlMs - (Date.now() - previewAt)));
    return () => clearTimeout(t);
  }, [previewAt, ttlMs]);

  // A requested action is followed on the node, for a bounded time. Leaving the page ends it.
  const followRun = flow.s === 'done' && flow.follow === 'polling' ? flow.runId : null;
  const followAction = flow.s === 'done' ? flow.action : null;
  useEffect(() => {
    if (followRun === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    const settle = (follow: Follow) => setFlow((f) => (f.s === 'done' && f.runId === followRun ? { ...f, follow } : f));
    const tick = () => {
      timer = setTimeout(async () => {
        if (!live) return;
        const action = followAction as NodeAction;
        try {
          const n = await admin.getNode(node.id);
          if (!live) return;
          const o = followOutcome(n, action, beforeAction.current);
          if (o === 'succeeded' || o === 'failed') {
            settle(o);
            changed.current(action);
            return;
          }
        } catch {
          // A read that fails is not an answer: the next one, or the limit, decides.
        }
        if (!live) return;
        if (Date.now() - startedAt >= ACTION_POLL_LIMIT_MS) {
          settle('gave_up');
          return;
        }
        tick();
      }, ACTION_POLL_MS);
    };
    tick();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [followRun, followAction, admin, node.id]);

  const land = useCallback(
    (action: NodeAction, result: AdminActionResult, checked: boolean) => {
      inFlight.current = false;
      changed.current(action);
      if (!alive.current) return;
      runs.current += 1;
      setFlow({ s: 'done', action, result, checked, follow: result.result === 'requested' ? 'polling' : 'none', runId: runs.current });
    },
    [],
  );
  const fail = useCallback((action: NodeAction, step: 'preview' | 'apply', preview: AdminPreview | null, key: string, e: unknown) => {
    inFlight.current = false;
    if (!alive.current) return;
    const failure = actionFailure(e);
    if (failure.kind === 'ambiguous' && step === 'apply') setFlow({ s: 'unknown', action, preview, key });
    else setFlow({ s: 'failed', action, step, failure });
  }, []);

  /** The one request of a confirmed action: a direct run, or the apply of a preview. "Check again" sends the same key. */
  const send = (action: NodeAction, preview: AdminPreview | null, key: string, checked: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setFlow({ s: 'sending', action, preview, key });
    const req = preview ? admin.applyAction(preview.preview_id, preview.confirm_token, key) : admin.runAction(action, node.id, key);
    req.then(
      (r) => land(action, r, checked),
      (e: unknown) => fail(action, 'apply', preview, key, e),
    );
  };

  const makePreview = (action: NodeAction) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setFlow({ s: 'previewing', action });
    admin.previewAction(action, node.id).then(
      (p) => {
        inFlight.current = false;
        if (alive.current) setFlow({ s: 'preview', action, preview: p, receivedAt: Date.now() });
      },
      (e: unknown) => fail(action, 'preview', null, '', e),
    );
  };

  const begin = (action: NodeAction, destructive: boolean) => {
    beforeAction.current = node.last_action;
    if (destructive) makePreview(action);
    else setFlow({ s: 'confirming', action });
  };

  const discard = (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => setFlow({ s: 'idle' })}>
      Discard
    </button>
  );
  const fresh = (action: NodeAction) => (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => makePreview(action)} disabled={!online}>
      Make a fresh preview
    </button>
  );

  let progress: ReactNode = null;
  switch (flow.s) {
    case 'idle':
      break;
    case 'confirming':
      progress = (
        <div className="confirm" role="group" aria-label={`Confirm ${ACTION_BUTTON[flow.action]}`}>
          <p>
            {ACTION_LABEL[flow.action]} {nameOf(node)}? It is done once.
          </p>
          <button type="button" className="btn btn-small" onClick={() => send(flow.action, null, newAdminIdempotencyKey(), false)} disabled={!online}>
            Confirm {ACTION_BUTTON[flow.action].toLowerCase()} of {node.label}
          </button>
          {discard}
        </div>
      );
      break;
    case 'previewing':
      progress = (
        <p className="state-body" role="status">
          Asking the Backend for a preview of {flow.action} on {nameOf(node)}…
        </p>
      );
      break;
    case 'preview': {
      const { preview, action } = flow;
      const lines = effectLines(preview);
      progress = (
        <>
          <div className="fleet-preview" role="group" aria-label={`Preview of ${action}`}>
            <p className="state-body">
              Preview {preview.preview_id} of {action} on {nameOf(node)}; it lapses at {formatBackendTime(preview.expires_at)} (the Backend&apos;s time). A
              preview changes nothing.
            </p>
            {lines.length > 0 && (
              <ul className="cap-list" aria-label={`What ${action} would do`}>
                {lines.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            )}
          </div>
          <div className="confirm" role="group" aria-label={`Confirm ${ACTION_BUTTON[action]}`}>
            <p>Apply this? It is done once, exactly as the preview shows.</p>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                // A preview that has lapsed is not sent: the Backend would refuse it.
                if (Date.now() - flow.receivedAt >= ttlMs) {
                  setFlow({ s: 'failed', action, step: 'apply', failure: { kind: 'stale', code: 'preview_expired', message: 'the preview lapsed', requestId: null } });
                  return;
                }
                send(action, preview, newAdminIdempotencyKey(), false);
              }}
              disabled={!online}
            >
              Confirm {ACTION_BUTTON[action].toLowerCase()} of {node.label}
            </button>
            {discard}
          </div>
        </>
      );
      break;
    }
    case 'sending':
      progress = (
        <p className="state-body" role="status">
          Sending {flow.action} for {nameOf(node)}…
        </p>
      );
      break;
    case 'unknown':
      progress = (
        <div className="notice" role="alert">
          <p>
            It is not known whether the Backend carried out {flow.action} on {nameOf(node)}. Checking again sends the same request under the same key,
            which the Backend answers once.
          </p>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => send(flow.action, flow.preview, flow.key, true)} disabled={!online}>
            Check again
          </button>
        </div>
      );
      break;
    case 'failed':
      progress = <FailureText failure={flow.failure} step={flow.step} action={flow.action} fresh={fresh(flow.action)} discard={discard} />;
      break;
    case 'done': {
      const { result, follow, checked } = flow;
      progress = (
        <div className="fleet-read">
          {checked && <p className="state-body">This is the Backend&apos;s answer to the request sent before; it was done once.</p>}
          <p className="state-body" role="status">
            {resultText(result)}
          </p>
          {follow === 'polling' && (
            <p className="state-body" role="status">
              Waiting for the node to report the end of {result.action}. Not done yet.
            </p>
          )}
          {follow === 'succeeded' && (
            <p className="state-body" role="status">
              Done: the node reports {result.action} as succeeded.
            </p>
          )}
          {follow === 'failed' && (
            <p className="state-body" role="alert">
              Not done: the node reports {result.action} as failed.
            </p>
          )}
          {follow === 'gave_up' && (
            <>
              <p className="state-body" role="status">
                The node has not reported the end of {result.action} within {ACTION_POLL_LIMIT_MS / 1000} s. It is not known whether it happened.
              </p>
              <button
                type="button"
                className="btn btn-small btn-secondary"
                onClick={() => {
                  runs.current += 1;
                  setFlow({ ...flow, follow: 'polling', runId: runs.current });
                }}
                disabled={!online}
              >
                Look again
              </button>
            </>
          )}
          {follow !== 'polling' && discard}
        </div>
      );
      break;
    }
  }

  return (
    <>
      <ul className="cap-list" aria-label="Node actions">
        {offers.map((o) => (
          <li key={o.action}>
            <span>{o.action}</span>{' '}
            {o.kind === 'offered' ? (
              <>
                <span>{o.destructive ? 'Needs a preview and a confirmation. ' : 'Needs one confirmation. '}</span>
                <button type="button" className="btn btn-small" onClick={() => begin(o.action, o.destructive)} disabled={!online || busy} aria-label={`${o.destructive ? 'Preview ' : ''}${ACTION_BUTTON[o.action]} ${node.label}`}>
                  {o.destructive ? `Preview ${ACTION_BUTTON[o.action].toLowerCase()}` : ACTION_BUTTON[o.action]}
                </button>
              </>
            ) : (
              <span>Not offered: {o.reason}</span>
            )}
          </li>
        ))}
      </ul>
      <div aria-live="polite">{progress}</div>
    </>
  );
}

/** A preview or an apply that did not go through, with its code and request id. */
function FailureText({ failure, step, action, fresh, discard }: { failure: ActionFailure; step: 'preview' | 'apply'; action: NodeAction; fresh: ReactNode; discard: ReactNode }) {
  const what = step === 'preview' ? `the preview of ${action}` : action;
  switch (failure.kind) {
    case 'stale':
      return (
        <div className="notice" role="alert">
          <p>
            The preview is stale ({failure.code}): {failure.message}
            {failure.requestId ? ` (request ID ${failure.requestId})` : ''}. Nothing was applied.
          </p>
          {fresh}
          {discard}
        </div>
      );
    case 'not_served':
      return (
        <>
          <Unavailable title="Not served" body={`This Backend does not serve ${what}.`} />
          {discard}
        </>
      );
    case 'ambiguous':
      // Only a preview gets here: it writes nothing, so asking again is safe.
      return (
        <div className="notice" role="alert">
          <p>It is not known whether the Backend answered {what}. A preview changes nothing; ask again.</p>
          {fresh}
          {discard}
        </div>
      );
    case 'refused':
      return (
        <div className="notice" role="alert">
          <p>
            <strong>{failure.title}</strong>: {failure.message} (code {failure.code}
            {failure.requestId ? `, request ID ${failure.requestId}` : ''}). Nothing was changed by this request.
          </p>
          {discard}
        </div>
      );
    case 'failed':
      return (
        <div className="notice" role="alert">
          <p>
            {what} failed: {failure.message}
            {failure.requestId ? ` (request ID ${failure.requestId})` : ''}.
          </p>
          {discard}
        </div>
      );
  }
}
