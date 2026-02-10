/**
 * Instant Reply Queue
 *
 * Provides immediate acknowledgment and in-order message processing
 * for OpenClaw channels.
 *
 * @example
 * ```typescript
 * import { enqueueMessage, startWorker } from "./queue";
 *
 * // Start the worker with a processor function
 * startWorker(async (context, item) => {
 *   // Process the message...
 *   return { success: true };
 * }, { enabled: true });
 *
 * // Enqueue a message
 * const id = enqueueMessage({
 *   channel: "discord",
 *   conversationKey: "discord:channel:123",
 *   body: "Hello!",
 *   // ...other context fields
 * });
 * ```
 */

export type {
  InboxItem,
  InboxItemInsert,
  InboxItemStatus,
  ProcessingResult,
  QueueConfig,
  QueuedMessageContext,
  QueueStats,
} from "./types.js";

export {
  acquireLock,
  cleanupOldItems,
  closeInbox,
  enqueue,
  getConversationItems,
  getInbox,
  getPendingConversations,
  getPendingCount,
  getStats,
  hasPendingItems,
  initInbox,
  markCompleted,
  markFailed,
  releaseLock,
} from "./inbox.js";

export {
  drainQueue,
  getWorkerStats,
  isWorkerRunning,
  startWorker,
  stopWorker,
  type MessageProcessor,
} from "./worker.js";

import type { QueuedMessageContext } from "./types.js";
// Re-export a convenience function for enqueuing with context
import { enqueue } from "./inbox.js";

/**
 * Enqueue a message for processing.
 * Returns the queue item ID.
 */
export function enqueueMessage(context: QueuedMessageContext): number {
  return enqueue({
    conversationKey: context.conversationKey,
    messagePayload: JSON.stringify(context),
  });
}

/**
 * Build a conversation key from channel and target info.
 */
export function buildConversationKey(params: {
  channel: string;
  accountId?: string;
  targetId: string;
  threadId?: string;
}): string {
  const parts = [params.channel];

  if (params.accountId) {
    parts.push(params.accountId);
  }

  parts.push(params.targetId);

  if (params.threadId) {
    parts.push(`thread:${params.threadId}`);
  }

  return parts.join(":");
}
