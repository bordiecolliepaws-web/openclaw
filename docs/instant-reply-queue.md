# Instant Reply Queue — Design

## Problem

When OpenClaw receives messages, the agent takes time to process. Users don't know if their message was received, especially when:

- Agent is busy with another request
- Processing takes a long time (complex queries, tool calls)
- Multiple messages arrive in quick succession

## Solution

**Instant Reply Queue**: Acknowledge messages immediately, then process in order.

## Current Flow

```
Discord/Telegram/etc
    ↓
Channel Monitor (src/discord/monitor/, src/telegram/, etc.)
    ↓
Debouncer (batches rapid messages)
    ↓
processDiscordMessage / processTelegramMessage
    ↓
dispatchInboundMessage (src/auto-reply/dispatch.ts)
    ↓
getReplyFromConfig (src/auto-reply/reply/get-reply.ts)
    ↓
runPreparedReply → Gateway → Agent Response
```

## Proposed Flow

```
Discord/Telegram/etc
    ↓
Channel Monitor
    ↓
Debouncer (batches rapid messages, ~2s window)
    ↓
[NEW] Instant Ack ("On it — give me a moment.")
    ↓
[NEW] Queue Message (SQLite inbox_items)
    ↓
[NEW] Queue Worker (per conversation_key, in-order)
    ↓
processDiscordMessage / etc.
    ↓
dispatchInboundMessage → getReplyFromConfig → Agent Response
```

## Key Design Decisions

### 1. Queue Location

Insert AFTER debouncer, BEFORE processing. This ensures:

- Debounced messages are already combined
- Ack goes out immediately after debounce window closes
- Processing happens in background

### 2. SQLite-backed Durable Queue

```sql
CREATE TABLE inbox_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_key TEXT NOT NULL,      -- e.g., "discord:channel:123"
  message_payload TEXT NOT NULL,       -- JSON serialized context
  status TEXT DEFAULT 'pending',       -- pending | processing | completed | failed
  locked_until INTEGER,                -- lease expiry (epoch ms)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retries INTEGER DEFAULT 0,
  error_message TEXT
);

CREATE INDEX idx_inbox_conversation ON inbox_items(conversation_key, status);
CREATE INDEX idx_inbox_pending ON inbox_items(status, locked_until);
```

### 3. Acknowledgment Message

```typescript
const ackMessage = "On it — give me a moment.";
// Or with emoji: "🔄 On it — give me a moment."
```

- Sent IMMEDIATELY after debounce flush
- Before queueing (so user sees it fast)
- Configurable per channel/agent

### 4. In-Order Processing Per Conversation

- One active job per `conversation_key`
- Lock mechanism prevents parallel processing
- Queue drains in FIFO order within each conversation
- Different conversations can process in parallel

### 5. Lease/Lock Mechanism

```typescript
const LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

async function acquireLock(conversationKey: string): Promise<InboxItem | null> {
  const now = Date.now();
  // Find oldest pending item for this conversation with expired/no lock
  const item = db
    .prepare(
      `
    SELECT * FROM inbox_items 
    WHERE conversation_key = ? 
      AND status = 'pending'
      AND (locked_until IS NULL OR locked_until < ?)
    ORDER BY created_at ASC
    LIMIT 1
  `,
    )
    .get(conversationKey, now);

  if (!item) return null;

  // Acquire lock
  db.prepare(
    `
    UPDATE inbox_items 
    SET locked_until = ?, status = 'processing', updated_at = ?
    WHERE id = ?
  `,
  ).run(now + LOCK_TIMEOUT_MS, now, item.id);

  return item;
}
```

### 6. Worker Loop

```typescript
async function processQueue() {
  // Get all unique conversation_keys with pending items
  const conversations = db
    .prepare(
      `
    SELECT DISTINCT conversation_key 
    FROM inbox_items 
    WHERE status = 'pending' OR (status = 'processing' AND locked_until < ?)
  `,
    )
    .all(Date.now());

  // Process one item per conversation (parallel across conversations)
  await Promise.all(
    conversations.map(async ({ conversation_key }) => {
      const item = await acquireLock(conversation_key);
      if (!item) return;

      try {
        await processInboxItem(item);
        markCompleted(item.id);
      } catch (err) {
        markFailed(item.id, err);
      }
    }),
  );
}
```

## Implementation Plan

### Phase 1: Core Queue Infrastructure

1. `src/queue/inbox.ts` — SQLite queue operations
2. `src/queue/worker.ts` — Background worker loop
3. `src/queue/types.ts` — Type definitions

### Phase 2: Integration Points

1. Modify `src/discord/monitor/message-handler.ts`:
   - After debounce flush, send ack
   - Queue message instead of immediate processing
2. Modify `src/telegram/` similarly
3. Add config options in `src/config/types.ts`

### Phase 3: Configuration

```typescript
// openclaw.json
{
  "queue": {
    "enabled": true,
    "ackMessage": "On it — give me a moment.",
    "ackDelayMs": 0,          // Delay before ack (0 = immediate)
    "lockTimeoutMs": 300000,  // 5 minutes
    "maxRetries": 3,
    "channels": ["discord", "telegram"]  // Which channels to queue
  }
}
```

## Files to Create/Modify

### New Files

- `src/queue/inbox.ts`
- `src/queue/worker.ts`
- `src/queue/types.ts`
- `src/queue/index.ts`

### Modify

- `src/discord/monitor/message-handler.ts` — Add queue integration
- `src/config/types.ts` — Add queue config types
- `src/config/schema.ts` — Add queue schema validation
- `src/gateway/server.impl.ts` — Start queue worker

## Testing Strategy

1. Unit tests for queue operations
2. Integration tests with mock Discord messages
3. E2E test with real SQLite and simulated message flow

## Rollback Plan

- Feature flag: `queue.enabled = false`
- If queue breaks, messages still go through (graceful degradation)
- SQLite file can be deleted to clear queue

---

## Next Steps

1. Create `src/queue/` directory structure
2. Implement SQLite schema and basic operations
3. Add queue to Discord message handler
4. Test locally before deploying
