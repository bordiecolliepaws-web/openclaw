# SPEC: Smart Triage + Queue System

## Vision

When a user sends a message, the system triages it: respond immediately for simple things, or have the main model formulate a task spec and queue it for later execution by the proactive worker. The user never waits for heavy work — they get an ack and can keep talking.

## Architecture

```
User message
       │
       ▼
   TRIAGE (llama3.2:3b via Ollama, <500ms)
       │
       ├── IMMEDIATE
       │     │
       │     ▼
       │   Main model processes and replies directly
       │   (existing OpenClaw flow, unchanged)
       │
       └── QUEUE
             │
             ▼
           Main model receives message + instruction:
           "Formulate a task spec for this request.
            Do NOT execute it. Write a clear spec that
            a worker can execute later without conversation context."
             │
             ▼
           Main model returns:
           - Task summary (1 line, user-facing)
           - Task spec (detailed, worker-facing)
           - Priority (low/normal/high/urgent)
           - Estimated effort (quick/medium/heavy)
             │
             ▼
           Store in queue (SQLite)
           Reply with task card: "📋 Queued: [summary]"
           Main model is FREE for next message
             │
             ▼
           (Later — proactive worker picks up)
           Worker reads spec → executes → posts result
           Edits task card with result or sends new message
```

## Design Intents (Constitutional)

These are the rules that MUST be preserved across all implementations:

### DI-1: Triage must never block

- Triage LLM call must complete in <2 seconds
- If Ollama is down or slow, default to IMMEDIATE
- Never make the user wait for classification

### DI-2: IMMEDIATE is the default

- When triage is uncertain, classify as IMMEDIATE
- Simple/ambiguous messages should never hit the queue
- The queue is for clearly heavy, multi-step, or time-consuming work

### DI-3: Main model formulates, doesn't execute (for QUEUE)

- For queued items, the main model's job is to UNDERSTAND and SPEC the task
- It should NOT start executing (no tool calls, no web searches)
- The spec must be self-contained — executable without conversation history
- This keeps the main model responsive for the next user message

### DI-4: One message per task

- Task card is a single message that gets edited with progress/results
- Never spam the channel with status updates as separate messages
- If results are too long for an edit, post a summary + link/file

### DI-5: User stays in control

- User can see queued tasks and their status
- User can cancel queued tasks
- User can reprioritize
- "queue: ..." prefix forces queue classification
- "now: ..." prefix forces immediate classification

### DI-6: Task specs are structured and self-contained

- Every queued task has: summary, full spec, priority, origin channel, context
- The spec includes enough context that a worker (or subagent) can execute
  it days later without needing the original conversation
- Think of it as writing a ticket for someone else to pick up

### DI-7: Proactive worker posts results to origin

- Results go back to the channel/thread where the task was created
- The original task card message gets edited with the result
- User gets notified (mention or reply) when a task completes

### DI-8: Graceful degradation

- If Ollama is down → skip triage, treat everything as IMMEDIATE
- If queue DB is corrupted → fall back to IMMEDIATE processing
- If proactive worker crashes → tasks stay in queue, retry on restart
- System should never be WORSE than current OpenClaw behavior

## Components

### 1. Triage Classifier

**Input:** User message text (+ optional recent context)
**Output:** `{ classification: "immediate" | "queue", confidence: number }`
**Model:** `llama3.2:3b` via Ollama
**Timeout:** 2000ms, fallback to IMMEDIATE

Prompt template:

```
Classify this chat message. Reply with exactly one word.

IMMEDIATE — greetings, simple questions, quick chat, reactions,
clarifications, anything that can be answered in a few seconds.

QUEUE — research tasks, analysis, building/coding requests,
multi-step work, anything needing web searches, file operations,
or more than 30 seconds of work.

Message: "{message}"

Classification:
```

### 2. Task Formulator (Main Model)

When triage returns QUEUE, the main model receives a modified system prompt:

```
The user sent a message that has been classified as a queued task.
Your job is to formulate a clear task specification — do NOT execute it.

Respond with this JSON structure:
{
  "summary": "1-line user-facing summary",
  "spec": "Detailed instructions for a worker to execute this task. Include all necessary context, constraints, expected output format, and any relevant background. The worker will not have access to the conversation history.",
  "priority": "low|normal|high|urgent",
  "effort": "quick|medium|heavy",
  "tags": ["research", "coding", ...]
}
```

### 3. Task Queue (SQLite)

```sql
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  summary TEXT NOT NULL,
  spec TEXT NOT NULL,
  priority TEXT DEFAULT 'normal',
  effort TEXT DEFAULT 'medium',
  tags TEXT,  -- JSON array
  status TEXT DEFAULT 'pending',  -- pending|working|completed|failed|cancelled

  -- Origin tracking
  origin_channel TEXT NOT NULL,  -- e.g., "discord:1470727913434251345"
  origin_message_id TEXT,
  ack_message_id TEXT,  -- Discord message ID to edit with results
  origin_session_key TEXT,

  -- Context
  user_id TEXT,
  user_message TEXT,  -- Original message for reference
  context TEXT,  -- Additional context from main model

  -- Execution
  worker_id TEXT,  -- Which worker/subagent picked it up
  result TEXT,  -- Final result
  error TEXT,

  -- Timestamps
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_priority ON tasks(priority, created_at);
```

### 4. Proactive Worker

- Polls the task queue on an interval (or event-driven)
- Picks highest priority pending task
- Executes using the task spec (spawns subagent or runs directly)
- Updates task status and posts results
- Edits the original ack message with results

Worker execution options:

- **Direct:** Worker calls the main model with the spec as a prompt
- **Subagent:** Spawn an isolated session (existing `sessions_spawn`)
- **Codex:** For coding tasks, use Codex CLI

### 5. Task Card UX

**On queue:**

```
📋 Queued: Research JAPEX Q3 earnings report
⏳ Priority: Normal
```

**In progress:**

```
📋 Research JAPEX Q3 earnings report
🔄 Working...
```

**Completed:**

```
📋 Research JAPEX Q3 earnings report
✅ Done

[results or summary with link to full report]
```

**Failed:**

```
📋 Research JAPEX Q3 earnings report
❌ Failed: [error reason]
🔄 Retry? React with 🔄
```

## Config

```json
{
  "inboxQueue": {
    "enabled": true,
    "triage": {
      "enabled": true,
      "model": "ollama/llama3.2:3b",
      "timeoutMs": 2000,
      "fallback": "immediate"
    },
    "taskCard": {
      "editInPlace": true,
      "showProgress": true
    },
    "worker": {
      "enabled": true,
      "pollIntervalMs": 5000,
      "maxConcurrent": 2,
      "executionMode": "subagent"
    },
    "dbPath": "data/tasks.sqlite"
  }
}
```

## Implementation Order

1. **Triage classifier** — Ollama call with fallback
2. **Task formulator** — Modified prompt for main model
3. **Task queue** — SQLite schema + CRUD operations
4. **Task card** — Discord message + edit-in-place
5. **Message handler integration** — Wire triage into Discord handler
6. **Proactive worker** — Queue consumer + execution + notification
7. **User controls** — Cancel, reprioritize, list tasks

## Migration from Current Queue

The existing `src/queue/` code (inbox.ts, worker.ts, etc.) handles raw message queueing.
The new system replaces it with:

- Triage at the gate (new)
- Task specs instead of raw messages (new)
- Edit-in-place acks (new)
- Proactive worker (new, replaces current worker.ts)

The existing `live-context.ts` pattern is still useful for IMMEDIATE messages
that need the Discord context object passed through.

## Testing Plan

1. Unit test triage classifier with sample messages
2. Unit test task formulator output structure
3. Integration test: message → triage → queue → worker → reply
4. Edge cases: Ollama down, queue full, worker crash, duplicate messages
5. UX test: verify task card edits look right in Discord
