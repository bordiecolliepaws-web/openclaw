/**
 * Instant Reply Queue — SQLite Inbox Operations
 *
 * Provides durable message queueing with lease-based locking
 * for in-order processing per conversation.
 */

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { InboxItem, InboxItemInsert, QueueStats } from "./types.js";

const DEFAULT_DB_PATH = ".openclaw/data/inbox.sqlite";
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/** Map a raw SQLite row (snake_case) to InboxItem (camelCase). */
function mapRow(row: Record<string, unknown>): InboxItem {
  return {
    id: row.id as number,
    conversationKey: row.conversation_key as string,
    messagePayload: row.message_payload as string,
    status: row.status as InboxItem["status"],
    lockedUntil: (row.locked_until as number | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    retries: row.retries as number,
    errorMessage: (row.error_message as string | null) ?? null,
  };
}

let db: Database.Database | null = null;
let dbPath: string | null = null;

/**
 * Initialize the inbox database.
 * Creates the database and tables if they don't exist.
 */
export function initInbox(customPath?: string): Database.Database {
  if (db && dbPath === customPath) {
    return db;
  }

  const resolvedPath = customPath ?? resolve(process.env.HOME ?? "~", DEFAULT_DB_PATH);

  // Ensure directory exists
  const dir = dirname(resolvedPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  db = new Database(resolvedPath);
  dbPath = customPath ?? null;

  // Enable WAL mode for better concurrent access
  db.pragma("journal_mode = WAL");

  // Create tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_key TEXT NOT NULL,
      message_payload TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      locked_until INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      retries INTEGER DEFAULT 0,
      error_message TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_inbox_conversation 
      ON inbox_items(conversation_key, status);
    CREATE INDEX IF NOT EXISTS idx_inbox_pending 
      ON inbox_items(status, locked_until);
    CREATE INDEX IF NOT EXISTS idx_inbox_created 
      ON inbox_items(created_at);
  `);

  return db;
}

/**
 * Get the current database instance, initializing if needed.
 */
export function getInbox(): Database.Database {
  if (!db) {
    return initInbox();
  }
  return db;
}

/**
 * Close the database connection.
 */
export function closeInbox(): void {
  if (db) {
    db.close();
    db = null;
    dbPath = null;
  }
}

/**
 * Add a new item to the inbox queue.
 */
export function enqueue(item: InboxItemInsert): number {
  const inbox = getInbox();
  const now = Date.now();

  const result = inbox
    .prepare(
      `
    INSERT INTO inbox_items (conversation_key, message_payload, status, created_at, updated_at)
    VALUES (?, ?, 'pending', ?, ?)
  `,
    )
    .run(item.conversationKey, item.messagePayload, now, now);

  return result.lastInsertRowid as number;
}

/**
 * Get all unique conversation keys that have pending work.
 */
export function getPendingConversations(): string[] {
  const inbox = getInbox();
  const now = Date.now();

  const rows = inbox
    .prepare(
      `
    SELECT conversation_key, MIN(created_at) as earliest
    FROM inbox_items 
    WHERE status = 'pending' 
       OR (status = 'processing' AND locked_until < ?)
    GROUP BY conversation_key
    ORDER BY earliest
  `,
    )
    .all(now) as Array<{ conversation_key: string }>;

  return rows.map((row) => row.conversation_key);
}

/**
 * Try to acquire a lock on the next pending item for a conversation.
 * Returns the item if lock acquired, null otherwise.
 */
export function acquireLock(
  conversationKey: string,
  lockTimeoutMs: number = DEFAULT_LOCK_TIMEOUT_MS,
): InboxItem | null {
  const inbox = getInbox();
  const now = Date.now();

  // Use a transaction to ensure atomicity
  const txn = inbox.transaction(() => {
    // Find oldest pending/stale item for this conversation
    const row = inbox
      .prepare(
        `
      SELECT * FROM inbox_items 
      WHERE conversation_key = ? 
        AND (status = 'pending' OR (status = 'processing' AND locked_until < ?))
      ORDER BY created_at ASC
      LIMIT 1
    `,
      )
      .get(conversationKey, now) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    const item = mapRow(row);

    // Acquire lock
    inbox
      .prepare(
        `
      UPDATE inbox_items 
      SET locked_until = ?, status = 'processing', updated_at = ?
      WHERE id = ?
    `,
      )
      .run(now + lockTimeoutMs, now, item.id);

    return {
      ...item,
      lockedUntil: now + lockTimeoutMs,
      status: "processing" as const,
      updatedAt: now,
    };
  });

  return txn() as InboxItem | null;
}

/**
 * Mark an item as completed and remove it from the queue.
 */
export function markCompleted(itemId: number): void {
  const inbox = getInbox();
  inbox.prepare("DELETE FROM inbox_items WHERE id = ?").run(itemId);
}

/**
 * Mark an item as failed, incrementing retry count.
 * If max retries exceeded, keeps status as 'failed'.
 * Otherwise, resets to 'pending' for retry.
 */
export function markFailed(
  itemId: number,
  errorMessage: string,
  maxRetries: number = 3,
): { willRetry: boolean; retryCount: number } {
  const inbox = getInbox();
  const now = Date.now();

  // Get current retry count
  const row = inbox.prepare("SELECT retries FROM inbox_items WHERE id = ?").get(itemId) as
    | { retries: number }
    | undefined;

  if (!row) {
    return { willRetry: false, retryCount: 0 };
  }

  const newRetryCount = row.retries + 1;
  const willRetry = newRetryCount < maxRetries;
  const newStatus = willRetry ? "pending" : "failed";

  inbox
    .prepare(
      `
    UPDATE inbox_items 
    SET status = ?, 
        retries = ?, 
        error_message = ?, 
        locked_until = NULL,
        updated_at = ?
    WHERE id = ?
  `,
    )
    .run(newStatus, newRetryCount, errorMessage, now, itemId);

  return { willRetry, retryCount: newRetryCount };
}

/**
 * Release a lock without completing (e.g., for graceful shutdown).
 */
export function releaseLock(itemId: number): void {
  const inbox = getInbox();
  const now = Date.now();

  inbox
    .prepare(
      `
    UPDATE inbox_items 
    SET status = 'pending', locked_until = NULL, updated_at = ?
    WHERE id = ? AND status = 'processing'
  `,
    )
    .run(now, itemId);
}

/**
 * Get queue statistics.
 */
export function getStats(): QueueStats {
  const inbox = getInbox();

  const counts = inbox
    .prepare(
      `
    SELECT status, COUNT(*) as count
    FROM inbox_items
    GROUP BY status
  `,
    )
    .all() as Array<{ status: string; count: number }>;

  const conversationCount = inbox
    .prepare(
      `
    SELECT COUNT(DISTINCT conversation_key) as count
    FROM inbox_items
    WHERE status IN ('pending', 'processing')
  `,
    )
    .get() as { count: number };

  const stats: QueueStats = {
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    totalConversations: conversationCount.count,
  };

  for (const row of counts) {
    if (row.status in stats) {
      stats[row.status as keyof Omit<QueueStats, "totalConversations">] = row.count;
    }
  }

  return stats;
}

/**
 * Get pending items for a specific conversation (for debugging).
 */
export function getConversationItems(conversationKey: string): InboxItem[] {
  const inbox = getInbox();

  return inbox
    .prepare(
      `
    SELECT * FROM inbox_items 
    WHERE conversation_key = ?
    ORDER BY created_at ASC
  `,
    )
    .all(conversationKey)
    .map((row) => mapRow(row as Record<string, unknown>));
}

/**
 * Clear all completed and failed items older than the specified age.
 */
export function cleanupOldItems(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
  const inbox = getInbox();
  const cutoff = Date.now() - maxAgeMs;

  const result = inbox
    .prepare(
      `
    DELETE FROM inbox_items 
    WHERE status IN ('completed', 'failed') 
      AND updated_at <= ?
  `,
    )
    .run(cutoff);

  return result.changes;
}

/**
 * Check if there are any pending items for a conversation.
 */
export function hasPendingItems(conversationKey: string): boolean {
  const inbox = getInbox();

  const row = inbox
    .prepare(
      `
    SELECT 1 FROM inbox_items 
    WHERE conversation_key = ? 
      AND status IN ('pending', 'processing')
    LIMIT 1
  `,
    )
    .get(conversationKey);

  return row !== undefined;
}

/**
 * Get the count of pending items for a conversation.
 */
export function getPendingCount(conversationKey: string): number {
  const inbox = getInbox();

  const row = inbox
    .prepare(
      `
    SELECT COUNT(*) as count FROM inbox_items 
    WHERE conversation_key = ? 
      AND status IN ('pending', 'processing')
  `,
    )
    .get(conversationKey) as { count: number };

  return row.count;
}
