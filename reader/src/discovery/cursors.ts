/**
 * Event cursors per instance (contracts/endpoint-discovery/v1, "Events"; rules rec-cursor, rec-resync). A cursor
 * belongs to the user and the instance, not the origin: it is kept per instance, persisted, resumed when the Reader
 * returns to that instance by any origin, and never presented to another instance, which would not know it.
 */
import type { KvStore } from '../storage/migrations';

export const CURSOR_PREFIX = 'discovery:cursor:v1:';

/** What one event stream reads and writes: the cursor of the one instance it is connected to. */
export interface EventCursor {
  load(): string | null;
  save(eventId: string): void;
  clear(): void;
}

export class CursorStore {
  private cursors = new Map<string, string>();

  constructor(private readonly kv: KvStore) {}

  /** Reads every persisted cursor at start. */
  async load(): Promise<void> {
    this.cursors.clear();
    for (const key of await this.kv.keys(CURSOR_PREFIX)) {
      const v = await this.kv.get(key);
      if (typeof v === 'string' && v) this.cursors.set(key.slice(CURSOR_PREFIX.length), v);
    }
  }

  get(instanceId: string): string | null {
    return this.cursors.get(instanceId) ?? null;
  }

  /** The cursor of one instance, for one event stream. It cannot read or write another instance's. */
  forInstance(instanceId: string): EventCursor {
    return {
      load: () => this.get(instanceId),
      save: (eventId) => {
        this.cursors.set(instanceId, eventId);
        void this.kv.put(CURSOR_PREFIX + instanceId, eventId).catch(() => {});
      },
      clear: () => {
        this.cursors.delete(instanceId);
        void this.kv.delete(CURSOR_PREFIX + instanceId).catch(() => {});
      },
    };
  }

  /** Sign-out: every cursor goes, since a cursor belongs to a user. */
  async clearAll(): Promise<void> {
    const ids = [...this.cursors.keys()];
    this.cursors.clear();
    await Promise.all(ids.map((id) => this.kv.delete(CURSOR_PREFIX + id)));
  }
}
