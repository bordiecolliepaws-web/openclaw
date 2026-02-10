import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  acquireLock,
  cleanupOldItems,
  closeInbox,
  enqueue,
  getConversationItems,
  getPendingConversations,
  getPendingCount,
  getStats,
  hasPendingItems,
  initInbox,
  markCompleted,
  markFailed,
  releaseLock,
} from "./inbox.js";

let testDir: string | null = null;

function setup(): string {
  testDir = mkdtempSync(join(tmpdir(), "openclaw-inbox-test-"));
  const dbPath = join(testDir, "inbox.sqlite");
  initInbox(dbPath);
  return dbPath;
}

afterEach(() => {
  closeInbox();
  if (testDir) {
    rmSync(testDir, { recursive: true, force: true });
    testDir = null;
  }
});

describe("initInbox", () => {
  test("creates a database file", () => {
    testDir = mkdtempSync(join(tmpdir(), "openclaw-inbox-test-"));
    const dbPath = join(testDir, "inbox.sqlite");
    initInbox(dbPath);
    expect(existsSync(dbPath)).toBe(true);
  });
});

describe("enqueue", () => {
  test("inserts an item and returns its id", () => {
    setup();
    const id = enqueue({
      conversationKey: "discord:channel:123",
      messagePayload: JSON.stringify({ body: "hello" }),
    });
    expect(id).toBeGreaterThan(0);
  });

  test("auto-increments ids", () => {
    setup();
    const id1 = enqueue({ conversationKey: "a", messagePayload: "{}" });
    const id2 = enqueue({ conversationKey: "a", messagePayload: "{}" });
    expect(id2).toBeGreaterThan(id1);
  });
});

describe("acquireLock", () => {
  test("acquires lock on pending item", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: '{"x":1}' });
    const item = acquireLock("conv:1");
    expect(item).not.toBeNull();
    expect(item!.conversationKey).toBe("conv:1");
    expect(item!.status).toBe("processing");
    expect(item!.lockedUntil).toBeGreaterThan(Date.now());
  });

  test("returns null when no pending items", () => {
    setup();
    const item = acquireLock("conv:nonexistent");
    expect(item).toBeNull();
  });

  test("does not double-lock active items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const first = acquireLock("conv:1");
    expect(first).not.toBeNull();
    const second = acquireLock("conv:1");
    expect(second).toBeNull();
  });

  test("reacquires lock after expiry", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    // Lock with 0ms timeout so it expires immediately
    const first = acquireLock("conv:1", 0);
    expect(first).not.toBeNull();
    // locked_until = now + 0 = now, and check is locked_until < now
    // We need time to advance by at least 1ms
    const start = Date.now();
    while (Date.now() === start) {
      /* spin */
    }
    const second = acquireLock("conv:1", 60000);
    expect(second).not.toBeNull();
    expect(second!.id).toBe(first!.id);
  });

  test("processes items in FIFO order", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: '{"order":1}' });
    enqueue({ conversationKey: "conv:1", messagePayload: '{"order":2}' });
    const first = acquireLock("conv:1");
    expect(JSON.parse(first!.messagePayload).order).toBe(1);
    markCompleted(first!.id);
    const second = acquireLock("conv:1");
    expect(JSON.parse(second!.messagePayload).order).toBe(2);
  });
});

describe("markCompleted", () => {
  test("removes the item from the queue", () => {
    setup();
    const id = enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    markCompleted(id);
    const items = getConversationItems("conv:1");
    expect(items).toHaveLength(0);
  });
});

describe("markFailed", () => {
  test("sets status to pending for retry", () => {
    setup();
    const id = enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const item = acquireLock("conv:1")!;
    const result = markFailed(item.id, "some error", 3);
    expect(result.willRetry).toBe(true);
    expect(result.retryCount).toBe(1);
    const items = getConversationItems("conv:1");
    expect(items[0]!.status).toBe("pending");
    expect(items[0]!.errorMessage).toBe("some error");
  });

  test("sets status to failed after max retries", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const item = acquireLock("conv:1")!;
    // Retry until max
    markFailed(item.id, "err", 2); // retry 1, willRetry true
    acquireLock("conv:1"); // re-lock
    const result = markFailed(item.id, "err", 2); // retry 2, willRetry false
    expect(result.willRetry).toBe(false);
    const items = getConversationItems("conv:1");
    expect(items[0]!.status).toBe("failed");
  });

  test("returns no retry for non-existent item", () => {
    setup();
    const result = markFailed(99999, "err", 3);
    expect(result.willRetry).toBe(false);
    expect(result.retryCount).toBe(0);
  });
});

describe("releaseLock", () => {
  test("resets item to pending", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const item = acquireLock("conv:1")!;
    releaseLock(item.id);
    const items = getConversationItems("conv:1");
    expect(items[0]!.status).toBe("pending");
    expect(items[0]!.lockedUntil).toBeNull();
  });
});

describe("getStats", () => {
  test("returns zeroes for empty queue", () => {
    setup();
    const stats = getStats();
    expect(stats.pending).toBe(0);
    expect(stats.processing).toBe(0);
    expect(stats.completed).toBe(0);
    expect(stats.failed).toBe(0);
    expect(stats.totalConversations).toBe(0);
  });

  test("counts pending and processing items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    enqueue({ conversationKey: "conv:2", messagePayload: "{}" });
    acquireLock("conv:1"); // now processing
    const stats = getStats();
    expect(stats.pending).toBe(1);
    expect(stats.processing).toBe(1);
    expect(stats.totalConversations).toBe(2);
  });
});

describe("hasPendingItems", () => {
  test("returns false for empty queue", () => {
    setup();
    expect(hasPendingItems("conv:1")).toBe(false);
  });

  test("returns true when items exist", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    expect(hasPendingItems("conv:1")).toBe(true);
  });

  test("returns true for processing items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    acquireLock("conv:1");
    expect(hasPendingItems("conv:1")).toBe(true);
  });
});

describe("getPendingConversations", () => {
  test("returns empty array for empty queue", () => {
    setup();
    expect(getPendingConversations()).toEqual([]);
  });

  test("returns unique conversation keys", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    enqueue({ conversationKey: "conv:2", messagePayload: "{}" });
    const convs = getPendingConversations();
    expect(convs).toContain("conv:1");
    expect(convs).toContain("conv:2");
    expect(convs).toHaveLength(2);
  });
});

describe("getPendingCount", () => {
  test("returns 0 for empty queue", () => {
    setup();
    expect(getPendingCount("conv:1")).toBe(0);
  });

  test("counts pending and processing items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    expect(getPendingCount("conv:1")).toBe(2);
    acquireLock("conv:1");
    expect(getPendingCount("conv:1")).toBe(2); // processing counts too
  });
});

describe("cleanupOldItems", () => {
  test("removes old failed items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const item = acquireLock("conv:1")!;
    markFailed(item.id, "err", 1); // maxRetries=1, so status=failed
    // Cleanup with 0 maxAge (removes everything)
    const removed = cleanupOldItems(0);
    expect(removed).toBe(1);
    expect(getConversationItems("conv:1")).toHaveLength(0);
  });

  test("does not remove pending items", () => {
    setup();
    enqueue({ conversationKey: "conv:1", messagePayload: "{}" });
    const removed = cleanupOldItems(0);
    expect(removed).toBe(0);
    expect(getConversationItems("conv:1")).toHaveLength(1);
  });
});
