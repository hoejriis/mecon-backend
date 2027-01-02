# Runbook: switching a production Reader to the public facade

This runbook moves a production Reader's API from the core to the public Reader API facade (`reader-backend/`), the first block of the move from a core-only Backend to the public components ([MIGRATION_STATUS.md](MIGRATION_STATUS.md)). It also covers the way back.

In this runbook, **the core** is the hosted Backend that serves the production Reader today and serves the session lookup and reader core behind the facade. It is not this repository's public `core/`. The facade's upstream stays that hosted Backend before and after the switch. What changes is only which of the two answers the browser's `/api/reader/v1/*` requests.

Only `/api/reader/v1/*` moves. The core keeps answering every other route it serves today (observations, device management, and so on) until those routes have switches of their own. The facade holds no state: sessions, devices, messages and events stay the core's, and the facade reaches them through the core's session lookup and reader core. So the switch changes nothing but the HTTP hop, in both directions.

This runbook was run against the production Reader (`reader.mecon.cloud`; the hosted Backend itself is `mecon.cloud`), after its rehearsal; the result and the 24-hour watch after it are recorded in [Deployments](DEPLOYMENTS.md). The way back below stays in place.

## The two states

| | Before (core direct) | After (through the facade) |
| --- | --- | --- |
| `https://<production name>/api/reader/v1/*` | proxied to the core's own Reader API | proxied to `mecon-reader-facade:8787`, which calls the core's `/internal/session-lookup/v1` and `/internal/reader-core/v1` |
| Other `/api/*` routes | the core | the core (unchanged) |
| Static Reader | the proxy | the proxy (unchanged) |
| Session cookie | set by the core | `__Host-mecon_session`, set by the facade, naming the core's session |

Whether a browser signed in before a switch stays signed in after it depends on the core's own cookie name and value. The rehearsal (step 3) checks this in both directions. If it does not hold, the switch signs every user out once, and the owner's yes in step 4 must cover that.

## Prerequisites

1. **A clean interop run at the core's release.** Run [`reader-backend/tests/facade_interop.py`](../reader-backend/tests/facade_interop.py) with the core's driver. Use the facade at the commit whose Reader API cases the core pins, against the core release that will serve production ([RUNBOOK_READER_FACADE_TEST.md](RUNBOOK_READER_FACADE_TEST.md), "The interop suite against the live core"). Record the counts (pass, fail, not applicable), and the cause of each failure, on the tracking Issue. A failure that is a real core or facade difference blocks the switch. A known harness gap does not, and is named as one.
2. **The facade release.** Its contracts (`contracts/reader-core/v1`, `contracts/session-lookup/v1`) must be the drafts the core serves. The image is pinned by digest, and the static Reader comes from the same release.
3. **A test deployment in front of the same core** ([RUNBOOK_READER_FACADE_TEST.md](RUNBOOK_READER_FACADE_TEST.md)), on the facade release from step 2, with its checks passing.
4. **The production service tokens.** The core issues the production facade its own named reader-core token (and session-lookup token, if it keeps them apart), separate from the test deployment's. Each token is minted on the host, written mode 400 owned by uid 10001, and never printed. With separate tokens, either deployment can be revoked without touching the other.
5. **The core's origin allow-list** already holds `https://<production name>`. It does today, since the core serves that name.
6. **A time slot.** By day, outside the core's backup window. Pick a time when a proxy reload's side effects are acceptable: a reload can close long-lived connections, such as event streams and WebSockets, on other sites behind the same proxy. Batch the reload with any other pending proxy change.

## Step 1: the production facade container

Deploy it exactly as the test deployment, with its own compose project and container name:
1. Copy [`deploy/reader-facade-test/`](../deploy/reader-facade-test/) to a new directory.
2. Change `name:` and `container_name:` to `mecon-reader-facade`.
3. Set `FACADE_ORIGIN=https://<production name>`.
4. Set `SECRETS_DIR` to the production token directory.

Start it and run the in-network health check from the test runbook's Deploy step 5. `"status":"ok"` means it reaches the core.

Nothing routes to it yet, so this step is invisible to users and needs no rollback beyond `docker compose down`.

## Step 2: the proxy change, written but not loaded

Change the production site's `/api/reader/v1/*` handler from the core to the facade. Leave everything else in the site block as it is.

```
handle /api/reader/v1/* {
    reverse_proxy mecon-reader-facade:8787 {
        flush_interval -1
    }
}
```

Keep `flush_interval -1`, because the event stream must not be buffered. Keep the handler ahead of any broader `/api/*` handler.

Before editing, copy the live proxy file beside itself as `<file>.pre<PR>`, where `<PR>` is the change that carries the switch. That copy is the way back. Validate the edited file with the proxy's own check (`caddy validate`) before any reload.

## Step 3: rehearse both directions on the test name

Make the same edit on the test name's site block and reload. Then run the checks below on it:
1. go facade, then core direct, then facade again;
2. time each reload from the command to the first good `health` answer;
3. check that a browser signed in before each reload is still signed in after it.

This rehearses the way back as well as the way forward.

Then run, with a test account, on the test name:
- the test runbook's Checks 1 to 8;
- the Reader end-to-end suite against `https://<test name>`, with counts;
- the native app's smoke flows against the test name, with counts.

Record every count and both reload times on the tracking Issue.

## Step 4: the switch (needs the owner's yes at the time)

1. Load the step 2 file with one reload.
2. Read `GET /api/reader/v1/health` on the production name every few seconds until it answers `ok` with a `session_lookup` member. Only the facade adds that member, so it shows requests now go through the facade. Record the time it flipped. Then, from outside, run the test runbook's Checks 1, 4, 5, 7 and 8 against `https://<production name>`.
3. Run the Reader end-to-end suite and the native app smoke flows against the production name with a test account, and record the counts.
4. At reload plus 30 minutes, check that long-lived connections on the proxy's other sites held up, if that proxy drops older connections a fixed time after a reload.

If any check in 2 or 3 fails with a cause that is not the test itself, take the way back at once. Do not debug in production.

## The way back

1. Copy `<file>.pre<PR>` over the live proxy file.
2. Reload once.
3. Read `GET /api/reader/v1/health` on the production name until it answers without a `session_lookup` member (the core's own answer again), and record the time. Then check that a signed-in browser still works.

The facade can keep running (nothing routes to it) until the cause is understood. It holds no state, so nothing needs migrating back. The way back takes one reload, and the rehearsal in step 3 measures how long.

## Watch

For 24 hours after the switch, watch:
- the facade's log: count ERROR lines, and any `session_lookup` other than `ok`;
- the core's reader-core and session-lookup answers: 4xx and 5xx counts per hour, against the same hours the day before the switch.

Stage 4 is done when both are flat. Record that on the tracking Issue.

## Afterwards

- Retire the test deployment, or keep it for the next block's rehearsal. Either way, its token stays separate from production's.
- Remove the core's own Reader API route only in a later, separate change, once the facade has run through a core release. Until then the way back stays one reload.
