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

  // Original handler context (channel-specific)
  handlerContext?: Record<string, unknown>;
}

export interface ProcessingResult {
  success: boolean;
  error?: string;
  retryable?: boolean;
}
