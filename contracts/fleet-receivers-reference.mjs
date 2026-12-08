// Reference model of the fleet receivers contract (fleet-receivers/v1/openapi.yaml): a core over a world of fleets
// and receivers, answering GET /fleet-receivers as the document says. validate-fleet-receivers.mjs replays every case
// against it; a real core replays the same cases.
import { createHash } from 'node:crypto';

export const MAX_KEYS = 10000;
export const MAX_BYTES = 2 << 20;
export const TOKENS = { valid: 'synthetic-fleet-receivers-token', wrong: 'synthetic-wrong-token', other_operation: 'synthetic-session-lookup-token' };

/** A core over a copy of `world`. `act` changes the world; `handle` answers one request. */
export const createCore = (world) => {
  const fleets = structuredClone(world.fleets);
  const receivers = structuredClone(world.receivers);
  let unavailable = false;
  let generated = 0;

  const sets = () => {
    const own = [];
    const fleeted = [];
    for (const r of Object.values(receivers)) {
      if (r.fleet === null || r.fleet === undefined) continue;
      fleeted.push(r.key);
      if (fleets[r.fleet].owner === world.owner) own.push(r.key);
    }
    return { own, fleeted };
  };

  const version = ({ own, fleeted }) => {
    const norm = (a) => a.map((k) => k.toUpperCase()).sort().join(',');
    return createHash('sha256').update(`${norm(own)}|${norm(fleeted)}`).digest('hex').slice(0, 16);
  };

  const error = (status, code) => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: { error: code } });

  return {
    act(a) {
      if ('move' in a) receivers[a.move].fleet = a.to;
      else if ('transfer' in a) fleets[a.transfer].owner = a.to;
      else if ('generate' in a) {
        for (let i = 0; i < a.generate; i++) {
          generated++;
          const key = createHash('sha256').update(`generated-receiver|${generated}`).digest('hex');
          receivers[`generated_${generated}`] = { key, fleet: a.to };
        }
      } else if ('unavailable' in a) unavailable = a.unavailable;
      else throw new Error(`unknown action ${JSON.stringify(a)}`);
    },
    handle({ authorization, ifNoneMatch } = {}) {
      if (authorization !== `Bearer ${TOKENS.valid}`) return error(401, 'service_unauthorized');
      if (unavailable) return error(503, 'core_unavailable');
      const s = sets();
      if (s.own.length > MAX_KEYS || s.fleeted.length > MAX_KEYS) return error(503, 'too_many');
      const v = version(s);
      const headers = { etag: `"${v}"`, 'cache-control': 'no-store' };
      if (ifNoneMatch === `"${v}"`) return { status: 304, headers, body: null };
      const body = { version: v, own: s.own, fleeted: s.fleeted };
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) return error(503, 'too_many');
      return { status: 200, headers: { ...headers, 'content-type': 'application/json' }, body };
    },
  };
};
