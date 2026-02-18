export type QueueMode =
  | "steer"
  | "followup"
  | "collect"
  | "steer-backlog"
  | "steer+backlog"
  | "queue"
  | "interrupt";
export type QueueDropPolicy = "old" | "new" | "summarize";

export type QueueModeByProvider = {
  whatsapp?: QueueMode;
  telegram?: QueueMode;
  discord?: QueueMode;
  googlechat?: QueueMode;
  slack?: QueueMode;
  signal?: QueueMode;
  imessage?: QueueMode;
  msteams?: QueueMode;
  webchat?: QueueMode;
};

export type InboxQueueTriageConfig = {
  /** Enable smart triage classification. Default: false */
  enabled?: boolean;

  /** Ollama model used for triage. Default: "ollama/llama3.2:3b" */
  model?: string;

  /** Triage timeout in milliseconds. Default: 2000 */
  timeoutMs?: number;

  /** Fallback policy when triage fails. Default: "immediate" */
  fallback?: "immediate";

  /** Optional Ollama base URL (without /v1 required). */
  baseUrl?: string;
};

export type InboxQueueTaskCardConfig = {
  /** Edit a single task card message in place. Default: true */
  editInPlace?: boolean;

  /** Show a working state update on the task card. Default: true */
  showProgress?: boolean;
};

export type InboxQueueWorkerConfig = {
  /** Enable proactive queued-task worker. Default: true */
  enabled?: boolean;

  /** Worker poll interval in milliseconds. Default: 5000 */
  pollIntervalMs?: number;

  /** Max concurrent task executions. Default: 2 */
  maxConcurrent?: number;

  /** Task execution strategy. Default: "subagent" */
  executionMode?: "direct" | "subagent" | "codex";
};

/**
 * Instant Reply Queue configuration.
 *
 * When enabled, incoming messages are acknowledged immediately and
 * processed in order per conversation via a durable SQLite queue.
 */
export type InboxQueueConfig = {
  /** Enable the instant reply queue. Default: false */
  enabled?: boolean;

  /** Message to send immediately when queueing. Default: "On it — give me a moment." */
  ackMessage?: string;

  /** Delay in ms before sending ack (0 = immediate). Default: 0 */
  ackDelayMs?: number;

  /** Lock timeout in ms before a stalled job is retried. Default: 300000 (5 minutes) */
  lockTimeoutMs?: number;

  /** Max retries before marking as failed. Default: 3 */
  maxRetries?: number;

  /** Channels to apply queueing to. Default: all channels */
  channels?: string[];

  /** Path to SQLite database file. Default: ~/.openclaw/data/inbox.sqlite */
  dbPath?: string;

  /** Skip ack for messages that include attachments. Default: false */
  skipAckForMedia?: boolean;

  /** Skip ack for messages that are replies/quotes. Default: false */
  skipAckForReplies?: boolean;

  /** Smart triage settings. */
  triage?: InboxQueueTriageConfig;

  /** Task-card presentation settings. */
  taskCard?: InboxQueueTaskCardConfig;

  /** Proactive worker settings for queued tasks. */
  worker?: InboxQueueWorkerConfig;
};
