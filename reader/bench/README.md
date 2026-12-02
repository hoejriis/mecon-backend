# Bluetooth connect bench

A small page that runs the Reader's normal "Connect Bluetooth device" and reports what happened as JSON. It
is for checking, on real hardware, that a slow pairing PIN no longer breaks the connect and that a large
contact list does not hold up "connected". It is not part of the Reader: it is built separately and is in
neither the production bundle nor the service worker's precache.

## What it runs

The same call the Reader's connect makes: `createDeviceSession('ble')` (`src/device/factory.ts`), then
`DeviceSession.connect()` (`src/device/session.ts`): the browser's device chooser, the GATT open, detection,
the Companion hello (APP_START, DEVICE_QUERY), and then the contact list (GET_CONTACTS) in the background.
It needs no signed-in session and never calls the Backend. The bench sends only reads, and never syncs
messages: detection's hello and device query, then APP_START, DEVICE_QUERY and GET_CONTACTS. Message sync
is switched off for the bench (the adapter option `messageSync: false`), so when the device pushes
MESSAGES_WAITING the bench does not send SYNC_NEXT_MESSAGE and leaves the device's message queue as it was.
It writes nothing to the device and sends nothing over radio.

## Build

```sh
cd reader
npm ci
npm run bench:build
```

Output, in `reader/dist-bench/`: `ble-connect-bench.js` (one self-contained script) and `ble-connect.html`
(the page: a button with `id="connect"` and `data-testid="bench-connect"`, and the script). The same entry,
`bench/ble-connect-entry.ts`, also bundles with plain esbuild
(`--bundle --format=iife --target=es2022 --platform=browser`). Serve the two files at any HTTPS or
localhost origin; Web Bluetooth needs a secure context.

## Run

Open the page in Chromium with Web Bluetooth enabled and click the button (the click is the user gesture
the chooser needs). One run per page load: reload for another. Poll `window.__benchResult` (a plain,
JSON-serialisable object, or `null` before the click); it is updated on every change and `done` turns
`true` when the run is over. `window.__bench.running` tells whether a run is under way.

## The result

| Field | Meaning |
| --- | --- |
| `schema` | Always `1`. |
| `done` | `false` while running; `true` once connect returned and the contact list settled (or the wait ended). |
| `startedAt` | Wall clock at the click, ISO 8601. All `...Ms` fields count from here. |
| `helloCompleteMs` | Time to "connected": the first moment the Companion hello (APP_START, DEVICE_QUERY) was complete. `null` if it never was. |
| `connectReturnedMs` | When `connect()` returned. |
| `connect` | `{ ok, error }` as `connect()` returned it; `error` is a code such as `response_timeout`, `write_timeout`, `connect_timeout`. `null` while pending. |
| `finalLink`, `finalPhase` | The session's link state (`connected`, `disconnected`, ...) and phase (`ready`, `failed`, ...) at the end. |
| `contacts` | Every contact-list state change in order: `{ state, atMs, count }`, state `loading`, then `loaded` or `failed`. `count` is the contacts held at that moment (a failed list holds none). |
| `contactsLoadingAtMs` | When the list started loading. |
| `contactsSettledAtMs` | When it reached `loaded` or `failed`; `null` if neither within the wait (10 minutes). |
| `contactsFinalState`, `contactsFinalCount` | Where the list ended, and how many contacts it holds. |
| `errors` | Error codes seen, each `{ code, message, atMs }`. `message` is the text the Reader printed for that code (for a timeout it names the request, e.g. `no answer to APP_START within 5000 ms`); `null` when none was printed. |
| `warns` | Every `console.warn` line that began with `[reader]`, with `atMs`. |
| `commandsSent` | The request names detection sent. |
| `detectedSummary` | Detection's one-line description of the device. |
| `detectedEvidence` | The facts detection decided from, one line each (what answered, what was refused, a failed or stalled write, a re-sent hello). No device keys and no PIN. |

A pass for a slow PIN: `connect.ok` is `true`, `helloCompleteMs` is a few seconds beyond the time taken to
answer the PIN, and `errors` and `warns` are empty. A pass for a large contact list: `helloCompleteMs` comes
well before `contactsSettledAtMs`, and `contactsFinalState` is `loaded` with the full count.

## Test

`bench/connectBench.test.ts` runs the bench against the simulated Companion (not hardware): a connected
run, a timeout run, and a stalled contact list.
