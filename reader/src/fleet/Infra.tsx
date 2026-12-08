import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AdminApiClient, AdminBroker, AdminCapabilities, AdminNode, AdminPeer, AdminProxy } from '../api/adminApi';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable } from '../components/States';
import { formatBackendTime, NOT_REPORTED } from './inventory';
import { NodeActionControls } from './NodeActions';
import type { NodeAction } from './nodeActionRules';
import { settle, type Infra, type Load } from './useInfra';

/*
 * The Infrastructure group of the Fleet workspace, read-only, for an Instance Admin: the nodes of the
 * Deployment (Backend instances, brokers, Connectors, Proxies) with the health the Backend states for
 * each, and the broker, Proxy and federation status. It is its own group: a node is never a device, is
 * not in the device list, the overview table or a device count, and no bulk action reaches it. A value
 * the Backend does not report says "not reported"; nothing is estimated. Every time shown is the
 * Backend's last observation, never the state now. The actions of a node are on its page (NodeActions.tsx).
 */

export const INFRA_PATH = '/fleet/infra';
export const infraNodePath = (id: string) => `${INFRA_PATH}/${encodeURIComponent(id)}`;

const KIND_TEXT: Record<AdminNode['kind'], string> = { backend: 'Backend instance', broker: 'Broker', connector: 'Connector', proxy: 'Proxy' };
const HEALTH_TEXT: Record<AdminNode['health'], string> = {
  ok: 'OK as last reported',
  stale: 'Stale: its last report is old',
  down: 'Down',
  unknown: 'Unknown: nothing has been reported',
};
const CONNECTIVITY_TEXT: Record<AdminNode['connectivity'], string> = {
  connected: 'Connected when last observed',
  unreachable: 'Unreachable when last observed',
  unknown: 'Connectivity unknown',
};
const ADMIN_STATE_TEXT: Record<AdminNode['admin_state'], string> = { in_service: 'In service', draining: 'Draining' };
const yesNo = (b: boolean) => (b ? 'Yes' : 'No');

/** When a node last reported: null is the contract's "never" (draft.2; 0 is a real time). Always the last observation, never now. */
export function reportText(at: number | null): string {
  return at === null ? NOT_REPORTED : `${formatBackendTime(at)} (the Backend's last observation, not live)`;
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <li>
      <span>{label}</span> <span>{value}</span>
    </li>
  );
}

/** What a read says when there is no value to show; null when there is one. */
function ReadState({ load, what, retry, online = true }: { load: Load<unknown>; what: string; retry?: () => void; online?: boolean }): ReactNode {
  switch (load.kind) {
    case 'idle':
      return online ? <Loading label={`Loading ${what}`} /> : <Offline />;
    case 'loading':
      return load.before === null ? <Loading label={`Loading ${what}`} /> : null;
    case 'not_served':
      return <Unavailable title="Not served" body={`This Backend does not serve the Admin API, so it has no ${what} to show.`} />;
    case 'refused':
      return (
        <Forbidden title="Refused" body={`The Backend refused to read ${what} (${load.code}): ${load.message}`}>
          {load.requestId && <p className="state-meta">Request ID: {load.requestId}</p>}
        </Forbidden>
      );
    case 'error':
      return (
        <ErrorState title={`Could not read ${what}`} body={`${load.code}: ${load.message}`} requestId={load.requestId}>
          {retry && (
            <button type="button" className="btn btn-small btn-secondary" onClick={retry} disabled={!online}>
              Try again
            </button>
          )}
        </ErrorState>
      );
    default:
      return null;
  }
}

function StaleNote({ load }: { load: Load<unknown> }) {
  if (load.kind !== 'ready' || load.stale === null) return null;
  return (
    <p className="notice" role="alert">
      Reading it again failed ({load.stale}). What is shown is from the read before.
    </p>
  );
}

/** The sidebar group: a separate group from the devices, with the nodes the Backend lists. */
export function InfraGroup({ infra, online, current }: { infra: Infra; online: boolean; current: string | null }) {
  const { nodes } = infra;
  const list = nodes.kind === 'ready' ? nodes.value.nodes : nodes.kind === 'loading' ? (nodes.before?.nodes ?? null) : null;
  return (
    <nav className="fleet-infra" aria-label="Infrastructure">
      <h2 className="conv-heading">Infrastructure</h2>
      {!online && <p className="notice">You are offline. What is shown is from the last read.</p>}
      <p className="secondary-link">
        <Link to={INFRA_PATH} aria-current={current === '' ? 'page' : undefined}>
          Status overview
        </Link>
      </p>
      {list === null ? (
        <ReadState load={nodes} what="the nodes" retry={infra.reload} online={online} />
      ) : (
        <>
          <StaleNote load={nodes} />
          {list.length === 0 ? (
            <Empty title="No nodes listed" body="The Backend lists no node." />
          ) : (
            <ul className="conv-list" aria-label="Nodes">
              {list.map((n) => (
                <li key={n.id}>
                  <Link to={infraNodePath(n.id)} className="conv" aria-current={n.id === current ? 'page' : undefined}>
                    <span className="conv-title">{n.label}</span>
                    <span className="conv-meta">{n.id}</span>
                    <span className="conv-meta">{[KIND_TEXT[n.kind], HEALTH_TEXT[n.health], CONNECTIVITY_TEXT[n.connectivity]].join(' · ')}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <button type="button" className="btn btn-small btn-secondary" onClick={infra.reload} disabled={!online}>
        Read infrastructure again
      </button>
    </nav>
  );
}

function PeerRows({ peer, isolatedAfter }: { peer: AdminPeer; isolatedAfter: number }) {
  return (
    <ul className="cap-list" aria-label={`Peer ${peer.instance_id}`}>
      <Field label="Peer" value={`${peer.instance_id}${peer.self ? ' (this Backend)' : ''}`} />
      <Field label="State" value={peer.state} />
      <Field label="Last converged" value={peer.last_converged_at === null ? NOT_REPORTED : reportText(peer.last_converged_at)} />
      <Field label="Authorization age" value={`${peer.authorization_age_s} s`} />
      <Field label="Isolated" value={peer.isolated ? `Yes (more than ${isolatedAfter} s)` : 'No'} />
      <Field label="Issues grants" value={yesNo(peer.issues_grants)} />
      <Field label="Accepts ingestion credentials and consent" value={yesNo(peer.accepts_ingestion)} />
      <Field label="Data held locally" value={peer.local_data} />
      <Field label="Owner action" value={peer.owner_action === 'export_by_hand' ? 'Export by hand' : 'None'} />
    </ul>
  );
}

function BrokerRows({ b }: { b: AdminBroker }) {
  return (
    <ul className="cap-list" aria-label={`Broker ${b.id}`}>
      <Field label="Broker" value={`${b.label} (${b.id}), ${b.role}`} />
      <Field label="Connectivity" value={CONNECTIVITY_TEXT[b.connectivity]} />
      <Field label="Health" value={HEALTH_TEXT[b.health]} />
      <Field label="Last report" value={reportText(b.last_report_at)} />
      <Field label="Devices online, as the broker last saw them" value={String(b.devices.online)} />
      <Field label="Devices unknown" value={String(b.devices.unknown)} />
      <Field label="Devices offline" value={String(b.devices.offline)} />
    </ul>
  );
}

function ProxyRows({ p }: { p: AdminProxy }) {
  return (
    <ul className="cap-list" aria-label={`Proxy ${p.id}`}>
      <Field label="Proxy" value={`${p.label} (${p.id})`} />
      <Field label="Connectivity" value={CONNECTIVITY_TEXT[p.connectivity]} />
      <Field label="Health" value={HEALTH_TEXT[p.health]} />
      <Field label="Last report" value={reportText(p.last_report_at)} />
      <Field label="Tunnel" value={p.tunnel === 'registered' ? 'Registered' : 'Not registered'} />
      <Field label="Routes forwarded" value={String(p.routes)} />
    </ul>
  );
}

/** The detail pane at /fleet/infra: the three status reads, each with its own state. */
export function InfraOverview({ infra, online }: { infra: Infra; online: boolean }) {
  const { federation, brokers, proxy } = infra.status;
  return (
    <div className="fleet-overview">
      <p className="secondary-link back-link">
        <Link to="/fleet">Back to fleet</Link>
      </p>
      <h2 className="conv-heading">Infrastructure status</h2>
      <p className="state-body">
        What the Backend last reported about the Deployment, not a live view. A value it does not report says {`"${NOT_REPORTED}"`}; nothing
        is estimated. Nothing here changes anything: the actions are on each node's page.
      </p>
      <section className="fleet-section" aria-labelledby="infra-fed-h">
        <h3 id="infra-fed-h">Federation</h3>
        <ReadState load={federation} what="the federation status" retry={infra.reload} online={online} />
        <StaleNote load={federation} />
        {federation.kind === 'ready' && (
          <>
            <p className="state-body">
              This Backend is {federation.value.instance_id}. A peer is isolated after more than {federation.value.isolated_after_s} s without
              authorization.
            </p>
            {federation.value.peers.length === 0 ? (
              <Empty title="No peers listed" body="The Backend lists no peer." />
            ) : (
              federation.value.peers.map((p) => <PeerRows key={p.instance_id} peer={p} isolatedAfter={federation.value.isolated_after_s} />)
            )}
          </>
        )}
      </section>
      <section className="fleet-section" aria-labelledby="infra-brk-h">
        <h3 id="infra-brk-h">Brokers</h3>
        <ReadState load={brokers} what="the broker status" retry={infra.reload} online={online} />
        <StaleNote load={brokers} />
        {brokers.kind === 'ready' &&
          (brokers.value.brokers.length === 0 ? <Empty title="No brokers listed" body="The Backend lists no broker." /> : brokers.value.brokers.map((b) => <BrokerRows key={b.id} b={b} />))}
      </section>
      <section className="fleet-section" aria-labelledby="infra-prx-h">
        <h3 id="infra-prx-h">Proxy</h3>
        <ReadState load={proxy} what="the Proxy status" retry={infra.reload} online={online} />
        <StaleNote load={proxy} />
        {proxy.kind === 'ready' &&
          (proxy.value.proxies.length === 0 ? <Empty title="No Proxy listed" body="The Backend lists no Proxy." /> : proxy.value.proxies.map((p) => <ProxyRows key={p.id} p={p} />))}
      </section>
    </div>
  );
}

function credentialText(n: AdminNode): string {
  // Admin API draft.2: a Backend instance never has one (its key is the endpoint catalogue's instance key).
  if (n.kind === 'backend') return 'Not applicable to a Backend instance';
  if (!n.credential) return NOT_REPORTED;
  if (n.credential.state === 'unset') return 'Not set';
  return n.credential.rotated_at === undefined ? 'Set; rotation time not reported' : `Set; last rotated ${formatBackendTime(n.credential.rotated_at)}`;
}

function lastActionText(n: AdminNode): string {
  const a = n.last_action;
  return a ? `${a.action}, ${a.state} (${formatBackendTime(a.at)})` : NOT_REPORTED;
}

/** The actions of one node: offered where the Backend lists them for the caller and the contract says they apply, else not offered with a reason. */
function NodeActions({ node, caps, admin, online, onChanged }: { node: AdminNode; caps: Load<AdminCapabilities>; admin: AdminApiClient; online: boolean; onChanged: (a: NodeAction) => void }) {
  const shown = ReadState({ load: caps, what: 'the actions the Backend lists', online });
  return (
    <section className="fleet-section" aria-labelledby="infra-act-h">
      <h3 id="infra-act-h">Actions</h3>
      {shown}
      {caps.kind === 'ready' ? (
        <>
          <p className="state-body">
            Each action is confirmed before it is sent. A destructive one is previewed first. Nothing here acts on a device.
          </p>
          <NodeActionControls node={node} caps={caps.value} admin={admin} online={online} onChanged={onChanged} />
        </>
      ) : (
        shown === null && <p className="state-body">The actions the Backend lists for this node: {NOT_REPORTED}.</p>
      )}
    </section>
  );
}

/** The detail pane at /fleet/infra/:nodeId: getNode, and the status of its kind as the Backend reports it. */
export function InfraNodePage({ nodeId, admin, infra, online }: { nodeId: string; admin: AdminApiClient; infra: Infra; online: boolean }) {
  const [node, setNode] = useState<Load<AdminNode>>({ kind: 'idle' });
  const [caps, setCaps] = useState<Load<AdminCapabilities>>({ kind: 'idle' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!online) return;
    let live = true;
    void settle(() => admin.getNode(nodeId), { kind: 'idle' }).then((r) => live && setNode(r));
    void settle(() => admin.getCapabilities(), { kind: 'idle' }).then((r) => live && setCaps(r));
    return () => {
      live = false;
    };
  }, [admin, nodeId, online, attempt]);
  const back = (
    <p className="secondary-link back-link">
      <Link to="/fleet">Back to fleet</Link>
    </p>
  );
  /** After an action: the infrastructure reads again (never the devices'), and this node unless it was removed. */
  const changed = (action: NodeAction) => {
    infra.reload();
    if (action !== 'node.remove') setAttempt((n) => n + 1);
  };
  if (node.kind !== 'ready') {
    return (
      <div className="fleet-device">
        {back}
        <h2 className="conv-heading">{nodeId}</h2>
        <ReadState load={node} what="the node" retry={() => {
            setNode({ kind: 'idle' });
            setCaps({ kind: 'idle' });
            setAttempt((n) => n + 1);
          }} online={online} />
      </div>
    );
  }
  const n = node.value;
  const broker = n.kind === 'broker' ? infra.status.brokers : null;
  const proxy = n.kind === 'proxy' ? infra.status.proxy : null;
  const brokerRow = broker?.kind === 'ready' ? broker.value.brokers.find((b) => b.id === n.id) : undefined;
  const proxyRow = proxy?.kind === 'ready' ? proxy.value.proxies.find((p) => p.id === n.id) : undefined;
  // Admin API draft.2: the peer that is this Backend instance is the one whose node_id names it.
  const federation = n.kind === 'backend' ? infra.status.federation : null;
  const peerRow = federation?.kind === 'ready' ? federation.value.peers.find((p) => p.node_id === n.id) : undefined;
  return (
    <div className="fleet-device">
      {back}
      <h2 className="conv-heading">{n.label}</h2>
      <p className="state-body">
        {KIND_TEXT[n.kind]} {n.id}. This is what the Backend last reported of it, not its state now.
      </p>
      <ul className="cap-list" aria-label="Node">
        <Field label="Health" value={HEALTH_TEXT[n.health]} />
        <Field label="Connectivity" value={CONNECTIVITY_TEXT[n.connectivity]} />
        <Field label="Last report" value={reportText(n.last_report_at)} />
        <Field label="Version" value={n.version === '' ? NOT_REPORTED : n.version} />
        <Field label="Administrative state" value={ADMIN_STATE_TEXT[n.admin_state]} />
        <Field label="Fleets served" value={String(n.serves_count)} />
        <Field label="Transport credential" value={credentialText(n)} />
        <Field label="Last action" value={lastActionText(n)} />
      </ul>
      {federation && (
        <section className="fleet-section" aria-labelledby="infra-node-fed-h">
          <h3 id="infra-node-fed-h">Federation</h3>
          <ReadState load={federation} what="the federation status" retry={infra.reload} online={online} />
          <StaleNote load={federation} />
          {federation.kind === 'ready' &&
            (peerRow ? (
              <PeerRows peer={peerRow} isolatedAfter={federation.value.isolated_after_s} />
            ) : (
              <p className="state-body">
                No peer of the federation status names this node. The whole status is on the <Link to={INFRA_PATH}>status overview</Link>.
              </p>
            ))}
        </section>
      )}
      {broker && (
        <section className="fleet-section" aria-labelledby="infra-node-brk-h">
          <h3 id="infra-node-brk-h">Broker status</h3>
          <ReadState load={broker} what="the broker status" retry={infra.reload} online={online} />
          <StaleNote load={broker} />
          {broker.kind === 'ready' && (brokerRow ? <BrokerRows b={brokerRow} /> : <p className="state-body">This broker is {NOT_REPORTED} in the broker status.</p>)}
        </section>
      )}
      {proxy && (
        <section className="fleet-section" aria-labelledby="infra-node-prx-h">
          <h3 id="infra-node-prx-h">Proxy status</h3>
          <ReadState load={proxy} what="the Proxy status" retry={infra.reload} online={online} />
          <StaleNote load={proxy} />
          {proxy.kind === 'ready' && (proxyRow ? <ProxyRows p={proxyRow} /> : <p className="state-body">This Proxy is {NOT_REPORTED} in the Proxy status.</p>)}
        </section>
      )}
      <NodeActions node={n} caps={caps} admin={admin} online={online} onChanged={changed} />
    </div>
  );
}

/** A direct link to an infrastructure route from a session without the admin capability: refused, with no request made. */
export function InfraRefused() {
  return (
    <div className="fleet-device">
      <p className="secondary-link back-link">
        <Link to="/fleet">Back to fleet</Link>
      </p>
      <Forbidden title="Infrastructure is not available to your account" body="Infrastructure is for Instance Admins, and your session does not name that role." />
    </div>
  );
}
