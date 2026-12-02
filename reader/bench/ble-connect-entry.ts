// The Bluetooth connect bench page's script. Built on its own (see bench/README.md); nothing here is in
// the shipped Reader bundle or its service worker.
//
// It runs the Reader's normal "Connect Bluetooth device": the same createDeviceSession('ble') and
// DeviceSession.connect() that DeviceContext's connect('ble') calls, with no sign-in session. The button's
// click is the user gesture the browser's chooser needs. The outcome is published on window.__benchResult.
import { createDeviceSession } from '../src/device/factory';
import { BENCH_SESSION_OPTIONS, runConnectBench, type BenchResult } from './connectBench';

type BenchWindow = Window & {
  __benchResult?: BenchResult | null;
  __bench?: { running: boolean; result(): BenchResult | null };
};
const w = window as BenchWindow;

// One run per page load: reload the page to run again (a second session on a still-open link would race the first).
let running = false;
w.__benchResult = null;
w.__bench = { get running() { return running; }, result: () => w.__benchResult ?? null };

function start(): void {
  if (running) return;
  running = true;
  // First thing in the click: the session's connect() reaches requestDevice() inside the gesture.
  const session = createDeviceSession('ble', BENCH_SESSION_OPTIONS);
  void runConnectBench(session, { onUpdate: (r) => { w.__benchResult = r; } })
    .catch((e) => {
      const base = w.__benchResult;
      w.__benchResult = { ...(base as BenchResult), done: true, errors: [...(base?.errors ?? []), { code: 'bench_exception', message: e instanceof Error ? e.message : String(e), atMs: 0 }] };
    })
    .finally(() => { /* the link is left as it ended; reload the page for another run */ });
}

document.getElementById('connect')?.addEventListener('click', start);
