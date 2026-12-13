import { useSyncExternalStore } from 'react';
import type { EndpointMonitor, MonitorState } from './monitor';

/**
 * The monitor's state as React state: the endpoint it chooses, why, which endpoints are up, whether none is, and
 * whether a sign-in is needed there. The next slice reads `choice` here (or uses the monitor's `onChoice` hook) to
 * move to another origin; nothing in this slice acts on it.
 */
export function useEndpointChoice(monitor: EndpointMonitor): MonitorState {
  return useSyncExternalStore(monitor.subscribe, monitor.getState, monitor.getState);
}
