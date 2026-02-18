/**
 * In-memory store for live (non-serializable) handler contexts.
 * Keyed by queue item ID. The worker retrieves these instead of
 * trying to deserialize circular Discord context objects from SQLite.
 */
const liveContexts = new Map<number, unknown>();

/**
 * Store a live context for a queue item.
 */
export function storeLiveContext(itemId: number, context: unknown): void {
  liveContexts.set(itemId, context);
}

/**
 * Retrieve and remove the live context for a queue item.
 */
export function takeLiveContext(itemId: number): unknown | undefined {
  const ctx = liveContexts.get(itemId);
  liveContexts.delete(itemId);
  return ctx;
}
