/**
 * Instant Reply Queue — Type Definitions
 *
 * Provides durable message queueing with immediate acknowledgment
 * and in-order processing per conversation.
 */

export type InboxItemStatus = "pending" | "processing" | "completed" | "failed";

export interface InboxItem {
  id: number;
  conversationKey: string;
  messagePayload: string; // JSON serialized
  status: InboxItemStatus;
  lockedUntil: number | null;
  createdAt: number;
  updatedAt: number;
  retries: number;
  errorMessage: string | null;
}

export interface InboxItemInsert {
  conversationKey: string;
  messagePayload: string;
}

export interface QueueConfig {
  /** Enable the instant reply queue */
  enabled: boolean;
  /** Message to send immediately when queueing */
  ackMessage?: string;
  /** Delay in ms before sending ack (0 = immediate) */
  ackDelayMs?: number;
  /** Lock timeout in ms (default: 5 minutes) */
  lockTimeoutMs?: number;
  /** Max retries before marking as failed */
  maxRetries?: number;
  /** Channels to apply queueing to */
  channels?: string[];
  /** Path to SQLite database file */
  dbPath?: string;
}

export interface QueueTriageConfig {
  /** Enable smart triage before queueing. */
  enabled?: boolean;
  /** Ollama model for triage classification. */
  model?: string;
  /** Timeout for triage classification. */
  timeoutMs?: number;
  /** Fallback mode when triage is unavailable. */
  fallback?: "immediate";
  /** Optional Ollama base URL for triage. */
  baseUrl?: string;
}

export interface QueueTaskCardConfig {
  /** Edit a single task card message in place. */
  editInPlace?: boolean;
  /** Show an in-progress working state in the card. */
  showProgress?: boolean;
}

export interface QueueProactiveWorkerConfig {
  /** Enable proactive task execution worker. */
  enabled?: boolean;
  /** Poll interval for pending tasks. */
  pollIntervalMs?: number;
  /** Max number of concurrent task executions. */
  maxConcurrent?: number;
  /** Execution strategy for queued tasks. */
  executionMode?: "direct" | "subagent" | "codex";
}

export interface QueueStats {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  totalConversations: number;
}

/**
 * Serializable message context for queue storage.
 * This should contain everything needed to process the message later.
 */
export interface QueuedMessageContext {
  // Core routing
  channel: string;
  accountId: string;
  conversationKey: string;

  // Message content
  body: string;
  rawBody?: string;
  mediaUrls?: string[];

  // Sender info
  senderId: string;
  senderName?: string;
  senderUsername?: string;

  // Target info
  from: string;
  to: string;
  sessionKey?: string;

  // Metadata
  messageId?: string;
  timestamp: number;
  isGroup: boolean;
  wasMentioned?: boolean;

  // Discord-specific
  guildId?: string;
  channelId?: string;
  threadId?: string;
}

export interface ProcessingResult {
  success: boolean;
  error?: string;
  retryable?: boolean;
}
