/**
 * Instant Reply Queue — Worker
 *
 * Background worker that processes queued messages in order per conversation.
 */

import type { QueueConfig, QueuedMessageContext, ProcessingResult, InboxItem } from "./types.js";
import { logVerbose } from "../globals.js";
import {
  acquireLock,
  closeInbox,
  getPendingConversations,
  getStats,
  initInbox,
  markCompleted,
  markFailed,
  releaseLock,
} from "./inbox.js";
import { takeLiveContext } from "./live-context.js";

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 3;

export type MessageProcessor = (
  context: QueuedMessageContext,
  item: InboxItem,
  liveContext?: unknown,
) => Promise<ProcessingResult>;

interface WorkerState {
  running: boolean;
  processing: Set<string>;
  pollInterval: ReturnType<typeof setInterval> | null;
  shutdownPromise: Promise<void> | null;
}

const state: WorkerState = {
  running: false,
  processing: new Set(),
  pollInterval: null,
  shutdownPromise: null,
};

let processor: MessageProcessor | null = null;
let config: QueueConfig = { enabled: false };

/**
 * Start the queue worker.
 */
export function startWorker(messageProcessor: MessageProcessor, queueConfig: QueueConfig): void {
  if (state.running) {
    logVerbose("queue worker: already running");
    return;
  }

  config = queueConfig;
  processor = messageProcessor;

  if (!config.enabled) {
    logVerbose("queue worker: disabled by config");
    return;
  }

  // Initialize database
  initInbox(config.dbPath);

  state.running = true;
  state.shutdownPromise = null;

  // Start polling
  const pollInterval = config.lockTimeoutMs
    ? Math.min(DEFAULT_POLL_INTERVAL_MS, config.lockTimeoutMs / 10)
    : DEFAULT_POLL_INTERVAL_MS;

  state.pollInterval = setInterval(() => {
    void pollAndProcess();
  }, pollInterval);

  logVerbose(`queue worker: started (poll interval: ${pollInterval}ms)`);

  // Initial poll
  void pollAndProcess();
}

/**
 * Stop the queue worker gracefully.
 */
export async function stopWorker(): Promise<void> {
  if (!state.running) {
    return;
  }

  logVerbose("queue worker: stopping...");

  state.running = false;

  // Stop polling
  if (state.pollInterval) {
    clearInterval(state.pollInterval);
    state.pollInterval = null;
  }

  // Wait for active processing to complete
  if (state.processing.size > 0) {
    logVerbose(`queue worker: waiting for ${state.processing.size} active jobs`);
    const maxWait = config.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const start = Date.now();

    while (state.processing.size > 0 && Date.now() - start < maxWait) {
      await sleep(100);
    }

    if (state.processing.size > 0) {
      logVerbose(`queue worker: ${state.processing.size} jobs still active after timeout`);
    }
  }

  closeInbox();
  logVerbose("queue worker: stopped");
}

/**
 * Check if the worker is running.
 */
export function isWorkerRunning(): boolean {
  return state.running;
}

/**
 * Get current worker stats.
 */
export function getWorkerStats(): {
  running: boolean;
  activeJobs: number;
  queueStats: ReturnType<typeof getStats> | null;
} {
  return {
    running: state.running,
    activeJobs: state.processing.size,
    queueStats: state.running ? getStats() : null,
  };
}

/**
 * Poll for pending conversations and process one item from each.
 */
async function pollAndProcess(): Promise<void> {
  if (!state.running || !processor) {
    return;
  }

  try {
    const conversations = getPendingConversations();

    if (conversations.length === 0) {
      return;
    }

    // Process one item per conversation in parallel
    const promises = conversations.map((conversationKey) =>
      processNextForConversation(conversationKey),
    );

    await Promise.allSettled(promises);
  } catch (err) {
    logVerbose(`queue worker: poll error: ${String(err)}`);
  }
}

/**
 * Process the next pending item for a conversation.
 */
async function processNextForConversation(conversationKey: string): Promise<void> {
  if (!state.running || !processor) {
    return;
  }

  // Skip if already processing this conversation
  if (state.processing.has(conversationKey)) {
    return;
  }

  const lockTimeoutMs = config.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;

  // Try to acquire lock
  const item = acquireLock(conversationKey, lockTimeoutMs);
  if (!item) {
    return;
  }

  state.processing.add(conversationKey);

  try {
    // Parse the message context
    let context: QueuedMessageContext;
    try {
      context = JSON.parse(item.messagePayload) as QueuedMessageContext;
    } catch (parseErr) {
      logVerbose(`queue worker: failed to parse message payload: ${String(parseErr)}`);
      markFailed(item.id, `Parse error: ${String(parseErr)}`, maxRetries);
      return;
    }

    // Retrieve the live (non-serializable) handler context
    const liveCtx = takeLiveContext(item.id);

    // Process the message
    logVerbose(`queue worker: processing ${conversationKey} item ${item.id}`);
    const result = await processor(context, item, liveCtx);

    if (result.success) {
      markCompleted(item.id);
      logVerbose(`queue worker: completed ${conversationKey} item ${item.id}`);
    } else {
      const { willRetry, retryCount } = markFailed(
        item.id,
        result.error ?? "Unknown error",
        maxRetries,
      );
      if (willRetry) {
        logVerbose(
          `queue worker: failed ${conversationKey} item ${item.id}, will retry (${retryCount}/${maxRetries})`,
        );
      } else {
        logVerbose(`queue worker: failed ${conversationKey} item ${item.id}, max retries exceeded`);
      }
    }
  } catch (err) {
    // Unexpected error - release lock for retry
    logVerbose(`queue worker: unexpected error for ${conversationKey}: ${String(err)}`);
    releaseLock(item.id);
  } finally {
    state.processing.delete(conversationKey);
  }
}

/**
 * Force process all pending items (for testing/debugging).
 */
export async function drainQueue(): Promise<{
  processed: number;
  failed: number;
}> {
  if (!processor) {
    return { processed: 0, failed: 0 };
  }

  let processed = 0;
  let failed = 0;

  while (true) {
    const conversations = getPendingConversations();
    if (conversations.length === 0) {
      break;
    }

    for (const conversationKey of conversations) {
      await processNextForConversation(conversationKey);
      const stats = getStats();
      processed = stats.completed;
      failed = stats.failed;
    }
  }

  return { processed, failed };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
