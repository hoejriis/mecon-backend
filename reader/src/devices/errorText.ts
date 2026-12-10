import { ApiError } from '../api/client';

/** A refusal or failure as the page says it: the Backend's message (or code) and its request id, when it gave one. */
export function errorText(e: unknown): { message: string; requestId: string | null } {
  if (e instanceof ApiError) return { message: e.message || e.code, requestId: e.requestId };
  return { message: e instanceof Error ? e.message : 'Unknown error', requestId: null };
}
