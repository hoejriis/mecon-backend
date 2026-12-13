import { useSyncExternalStore } from 'react';
import type { EndpointMonitor, MonitorState } from './monitor';

/**
 * The monitor's state as React state: the endpoint it chooses, why, which endpoints are up, whether none is, and
 * whether a sign-in is needed there. HandoffNotice reads it; the move itself is made by the runtime from the
 * monitor's `onChoice` hook.
 */
export function useEndpointChoice(monitor: EndpointMonitor): MonitorState {
  return useSyncExternalStore(monitor.subscribe, monitor.getState, monitor.getState);
}
