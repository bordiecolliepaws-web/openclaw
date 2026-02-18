import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TaskEffort = "quick" | "medium" | "heavy";
export type TaskStatus = "pending" | "working" | "completed" | "failed" | "cancelled";

export type TaskRecord = {
  id: number;
  summary: string;
  spec: string;
  priority: TaskPriority;
  effort: TaskEffort;
  tags: string[];
  status: TaskStatus;
  originChannel: string;
  originMessageId: string | null;
  ackMessageId: string | null;
  originSessionKey: string | null;
  userId: string | null;
  userMessage: string | null;
  context: string | null;
  workerId: string | null;
  result: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
};

export type TaskInsert = {
  summary: string;
  spec: string;
  priority?: TaskPriority;
  effort?: TaskEffort;
  tags?: string[];
  status?: TaskStatus;
  originChannel: string;
  originMessageId?: string;
  ackMessageId?: string;
  originSessionKey?: string;
  userId?: string;
  userMessage?: string;
  context?: string;
};

const DEFAULT_TASK_DB_PATH = "data/tasks.sqlite";

let db: Database.Database | null = null;
let dbPath: string | null = null;

function resolveTaskDbPath(customPath?: string): string {
  if (customPath?.trim()) {
    return resolve(customPath);
  }
  return resolve(process.cwd(), DEFAULT_TASK_DB_PATH);
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((entry) => String(entry).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function asText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function mapRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: Number(row.id),
    summary: asText(row.summary),
    spec: asText(row.spec),
    priority: (row.priority as TaskPriority) ?? "normal",
    effort: (row.effort as TaskEffort) ?? "medium",
    tags: parseTags(row.tags),
    status: (row.status as TaskStatus) ?? "pending",
    originChannel: asText(row.origin_channel),
    originMessageId: (row.origin_message_id as string | null) ?? null,
    ackMessageId: (row.ack_message_id as string | null) ?? null,
    originSessionKey: (row.origin_session_key as string | null) ?? null,
    userId: (row.user_id as string | null) ?? null,
    userMessage: (row.user_message as string | null) ?? null,
    context: (row.context as string | null) ?? null,
    workerId: (row.worker_id as string | null) ?? null,
    result: (row.result as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    createdAt: Number(row.created_at ?? 0),
    startedAt: (row.started_at as number | null) ?? null,
    completedAt: (row.completed_at as number | null) ?? null,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function getPriorityOrderSql(): string {
  return "CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END";
}

export function initTaskQueue(customPath?: string): Database.Database {
  const resolvedPath = resolveTaskDbPath(customPath);
  if (db && dbPath === resolvedPath) {
    return db;
  }

  const dir = dirname(resolvedPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  db = new Database(resolvedPath);
  dbPath = resolvedPath;

  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      summary TEXT NOT NULL,
      spec TEXT NOT NULL,
      priority TEXT DEFAULT 'normal',
      effort TEXT DEFAULT 'medium',
      tags TEXT,
      status TEXT DEFAULT 'pending',

      origin_channel TEXT NOT NULL,
      origin_message_id TEXT,
      ack_message_id TEXT,
      origin_session_key TEXT,

      user_id TEXT,
      user_message TEXT,
      context TEXT,

      worker_id TEXT,
      result TEXT,
      error TEXT,

      created_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority, created_at);
  `);

  return db;
}

export function getTaskQueue(customPath?: string): Database.Database {
  if (!db) {
    return initTaskQueue(customPath);
  }
  return db;
}

export function closeTaskQueue(): void {
  if (!db) {
    return;
  }
  db.close();
  db = null;
  dbPath = null;
}

export function createTask(input: TaskInsert): TaskRecord {
  const queue = getTaskQueue();
  const now = Date.now();

  const result = queue
    .prepare(
      `
      INSERT INTO tasks (
        summary,
        spec,
        priority,
        effort,
        tags,
        status,
        origin_channel,
        origin_message_id,
        ack_message_id,
        origin_session_key,
        user_id,
        user_message,
        context,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      input.summary,
      input.spec,
      input.priority ?? "normal",
      input.effort ?? "medium",
      JSON.stringify(input.tags ?? []),
      input.status ?? "pending",
      input.originChannel,
      input.originMessageId ?? null,
      input.ackMessageId ?? null,
      input.originSessionKey ?? null,
      input.userId ?? null,
      input.userMessage ?? null,
      input.context ?? null,
      now,
      now,
    );

  const inserted = getTaskById(Number(result.lastInsertRowid));
  if (!inserted) {
    throw new Error("task insert failed");
  }
  return inserted;
}

export function getTaskById(id: number): TaskRecord | null {
  const queue = getTaskQueue();
  const row = queue.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return null;
  }
  return mapRow(row);
}

export function listTasks(params?: { status?: TaskStatus; limit?: number }): TaskRecord[] {
  const queue = getTaskQueue();
  const limit = Math.max(1, Math.min(params?.limit ?? 20, 200));
  const rows = params?.status
    ? (queue
        .prepare(
          `
            SELECT * FROM tasks
            WHERE status = ?
            ORDER BY ${getPriorityOrderSql()}, created_at ASC
            LIMIT ?
          `,
        )
        .all(params.status, limit) as Array<Record<string, unknown>>)
    : (queue
        .prepare(
          `
            SELECT * FROM tasks
            ORDER BY created_at DESC
            LIMIT ?
          `,
        )
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((row) => mapRow(row));
}

export function claimNextPendingTask(workerId: string): TaskRecord | null {
  const queue = getTaskQueue();
  const now = Date.now();

  const txn = queue.transaction(() => {
    const row = queue
      .prepare(
        `
          SELECT * FROM tasks
          WHERE status = 'pending'
          ORDER BY ${getPriorityOrderSql()}, created_at ASC
          LIMIT 1
        `,
      )
      .get() as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    const id = Number(row.id);
    const update = queue
      .prepare(
        `
          UPDATE tasks
          SET status = 'working',
              worker_id = ?,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ? AND status = 'pending'
        `,
      )
      .run(workerId, now, now, id);

    if (update.changes === 0) {
      return null;
    }

    return {
      ...row,
      status: "working",
      worker_id: workerId,
      started_at: row.started_at ?? now,
      updated_at: now,
    } as Record<string, unknown>;
  });

  const claimed = txn();
  if (!claimed) {
    return null;
  }
  return mapRow(claimed);
}

export function requeueWorkingTasks(): number {
  const queue = getTaskQueue();
  const now = Date.now();
  const result = queue
    .prepare(
      `
        UPDATE tasks
        SET status = 'pending',
            worker_id = NULL,
            updated_at = ?
        WHERE status = 'working'
      `,
    )
    .run(now);
  return result.changes;
}

export function setTaskAckMessageId(taskId: number, ackMessageId: string): void {
  const queue = getTaskQueue();
  queue
    .prepare(
      `
        UPDATE tasks
        SET ack_message_id = ?, updated_at = ?
        WHERE id = ?
      `,
    )
    .run(ackMessageId, Date.now(), taskId);
}

export function markTaskCompleted(taskId: number, resultText: string): void {
  const queue = getTaskQueue();
  const now = Date.now();
  queue
    .prepare(
      `
        UPDATE tasks
        SET status = 'completed',
            result = ?,
            error = NULL,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
    )
    .run(resultText, now, now, taskId);
}

export function markTaskFailed(taskId: number, errorText: string): void {
  const queue = getTaskQueue();
  const now = Date.now();
  queue
    .prepare(
      `
        UPDATE tasks
        SET status = 'failed',
            error = ?,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
    )
    .run(errorText, now, now, taskId);
}

export function cancelTask(taskId: number): boolean {
  const queue = getTaskQueue();
  const now = Date.now();
  const result = queue
    .prepare(
      `
        UPDATE tasks
        SET status = 'cancelled',
            updated_at = ?
        WHERE id = ? AND status IN ('pending', 'working')
      `,
    )
    .run(now, taskId);
  return result.changes > 0;
}

export function reprioritizeTask(taskId: number, priority: TaskPriority): boolean {
  const queue = getTaskQueue();
  const now = Date.now();
  const result = queue
    .prepare(
      `
        UPDATE tasks
        SET priority = ?, updated_at = ?
        WHERE id = ?
      `,
    )
    .run(priority, now, taskId);
  return result.changes > 0;
}
