import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../agents/agent-scope.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { DEFAULT_AGENT_WORKSPACE_DIR } from "../agents/workspace.js";
import { editMessageDiscord } from "../discord/send.messages.js";
import { sendMessageDiscord } from "../discord/send.outbound.js";
import { logVerbose } from "../globals.js";
import { buildCompletedTaskCard, buildFailedTaskCard, buildWorkingTaskCard } from "./task-card.js";
import {
  claimNextPendingTask,
  closeTaskQueue,
  getTaskById,
  initTaskQueue,
  markTaskCompleted,
  markTaskFailed,
  requeueWorkingTasks,
  setTaskAckMessageId,
  type TaskRecord,
} from "./tasks.js";

type WorkerExecutionMode = "direct" | "subagent" | "codex";

type WorkerConfig = {
  enabled?: boolean;
  pollIntervalMs?: number;
  maxConcurrent?: number;
  executionMode?: WorkerExecutionMode;
};

type TaskCardConfig = {
  editInPlace?: boolean;
  showProgress?: boolean;
};

type ProactiveWorkerRuntime = {
  cfg: OpenClawConfig;
  workerCfg: Required<Pick<WorkerConfig, "pollIntervalMs" | "maxConcurrent" | "executionMode">>;
  taskCardCfg: Required<Pick<TaskCardConfig, "editInPlace" | "showProgress">>;
  workerId: string;
  dbPath?: string;
};

const DEFAULT_POLL_MS = 5000;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_EXECUTION_MODE: WorkerExecutionMode = "subagent";
const DEFAULT_EXEC_TIMEOUT_MS = 15 * 60 * 1000;

let runtime: ProactiveWorkerRuntime | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
const activeRuns = new Map<number, Promise<void>>();

function parseTaskContext(raw: string | null): {
  accountId?: string;
  channelId?: string;
  agentId?: string;
} {
  if (!raw?.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      accountId: typeof parsed.accountId === "string" ? parsed.accountId : undefined,
      channelId: typeof parsed.channelId === "string" ? parsed.channelId : undefined,
      agentId: typeof parsed.agentId === "string" ? parsed.agentId : undefined,
    };
  } catch {
    return {};
  }
}

function resolveTaskChannelId(
  task: TaskRecord,
  context: ReturnType<typeof parseTaskContext>,
): string | null {
  if (context.channelId?.trim()) {
    return context.channelId.trim();
  }

  if (task.originChannel.startsWith("discord:")) {
    return task.originChannel.slice("discord:".length).trim() || null;
  }
  if (task.originChannel.startsWith("channel:")) {
    return task.originChannel.slice("channel:".length).trim() || null;
  }
  return null;
}

async function updateTaskCard(task: TaskRecord, content: string): Promise<void> {
  if (!runtime) {
    return;
  }

  const context = parseTaskContext(task.context);
  const channelId = resolveTaskChannelId(task, context);
  if (!channelId) {
    return;
  }

  const accountId = context.accountId;

  if (runtime.taskCardCfg.editInPlace && task.ackMessageId) {
    await editMessageDiscord(channelId, task.ackMessageId, { content }, { accountId });
    return;
  }

  const sent = await sendMessageDiscord(`channel:${channelId}`, content, { accountId });
  if (sent.messageId) {
    setTaskAckMessageId(task.id, sent.messageId);
    task.ackMessageId = sent.messageId;
  }
}

function resolveTaskExecutionPrompt(task: TaskRecord): string {
  return [
    "Execute this queued task now.",
    "Follow the spec exactly and provide a final user-facing result.",
    "If needed, use tools. Keep your final response concise but complete.",
    "",
    `Task summary: ${task.summary}`,
    "",
    "Task spec:",
    task.spec,
  ].join("\n");
}

async function executeTask(task: TaskRecord): Promise<string> {
  if (!runtime) {
    throw new Error("worker runtime not initialized");
  }

  const context = parseTaskContext(task.context);
  const agentId =
    context.agentId ??
    resolveSessionAgentId({
      sessionKey: task.originSessionKey ?? undefined,
      config: runtime.cfg,
    });

  const workspaceDir =
    resolveAgentWorkspaceDir(runtime.cfg, agentId) ?? DEFAULT_AGENT_WORKSPACE_DIR;
  const agentDir = resolveAgentDir(runtime.cfg, agentId);

  const mode = runtime.workerCfg.executionMode;
  const sessionId = `${mode}-task-${task.id}-${crypto.randomUUID()}`;
  const runId = `queue-task-run-${task.id}-${crypto.randomUUID()}`;
  const sessionKey = `queue:task:${task.id}`;

  const timeoutMs = DEFAULT_EXEC_TIMEOUT_MS;

  let tempDir = "";
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-queue-task-"));
    const sessionFile = path.join(tempDir, "session.jsonl");

    const result = await runEmbeddedPiAgent({
      sessionId,
      sessionKey,
      agentId,
      sessionFile,
      workspaceDir,
      agentDir,
      config: runtime.cfg,
      prompt: resolveTaskExecutionPrompt(task),
      timeoutMs,
      runId,
      thinkLevel: "high",
      reasoningLevel: "on",
      verboseLevel: "off",
    });

    const text =
      result.payloads
        ?.map((payload) => payload.text?.trim())
        .filter(Boolean)
        .join("\n\n")
        .trim() ?? "";

    if (!text) {
      throw new Error("task completed with empty output");
    }

    return text;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function runClaimedTask(task: TaskRecord): Promise<void> {
  try {
    if (runtime?.taskCardCfg.showProgress) {
      await updateTaskCard(
        task,
        buildWorkingTaskCard({
          id: task.id,
          summary: task.summary,
        }),
      );
    }

    const resultText = await executeTask(task);
    markTaskCompleted(task.id, resultText);

    const latest = getTaskById(task.id);
    if (!latest) {
      return;
    }

    await updateTaskCard(
      latest,
      buildCompletedTaskCard({
        id: latest.id,
        summary: latest.summary,
        result: resultText,
        mentionUserId: latest.userId,
      }),
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    markTaskFailed(task.id, reason);

    const latest = getTaskById(task.id) ?? task;
    await updateTaskCard(
      latest,
      buildFailedTaskCard({
        id: latest.id,
        summary: latest.summary,
        error: reason,
      }),
    ).catch((cardErr) => {
      logVerbose(`task worker failed to update failed card ${task.id}: ${String(cardErr)}`);
    });

    logVerbose(`task worker failed task ${task.id}: ${reason}`);
  }
}

async function pollAndRun(): Promise<void> {
  if (!runtime) {
    return;
  }

  while (activeRuns.size < runtime.workerCfg.maxConcurrent) {
    let task: TaskRecord | null = null;
    try {
      task = claimNextPendingTask(runtime.workerId);
    } catch (err) {
      logVerbose(`task worker claim failed: ${String(err)}`);
      return;
    }

    if (!task) {
      return;
    }

    const run = runClaimedTask(task)
      .catch((err) => {
        logVerbose(`task worker unexpected run error: ${String(err)}`);
      })
      .finally(() => {
        activeRuns.delete(task.id);
      });

    activeRuns.set(task.id, run);
  }
}

export function startProactiveTaskWorker(cfg: OpenClawConfig): void {
  const workerCfg = cfg.inboxQueue?.worker as WorkerConfig | undefined;
  if (workerCfg?.enabled === false) {
    return;
  }

  if (pollTimer) {
    return;
  }

  const taskCardCfg = cfg.inboxQueue?.taskCard as TaskCardConfig | undefined;

  runtime = {
    cfg,
    workerCfg: {
      pollIntervalMs: Math.max(1000, workerCfg?.pollIntervalMs ?? DEFAULT_POLL_MS),
      maxConcurrent: Math.max(1, workerCfg?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT),
      executionMode: workerCfg?.executionMode ?? DEFAULT_EXECUTION_MODE,
    },
    taskCardCfg: {
      editInPlace: taskCardCfg?.editInPlace ?? true,
      showProgress: taskCardCfg?.showProgress ?? true,
    },
    workerId: `worker-${process.pid}-${Date.now()}`,
    dbPath: cfg.inboxQueue?.dbPath,
  };

  try {
    initTaskQueue(runtime.dbPath);
    const requeued = requeueWorkingTasks();
    if (requeued > 0) {
      logVerbose(`task worker requeued ${requeued} working task(s) on startup`);
    }
  } catch (err) {
    logVerbose(`task worker disabled (task db unavailable): ${String(err)}`);
    runtime = null;
    return;
  }

  pollTimer = setInterval(() => {
    void pollAndRun();
  }, runtime.workerCfg.pollIntervalMs);

  void pollAndRun();
  logVerbose(
    `task worker started (poll=${runtime.workerCfg.pollIntervalMs}ms, maxConcurrent=${runtime.workerCfg.maxConcurrent}, mode=${runtime.workerCfg.executionMode})`,
  );
}

export async function stopProactiveTaskWorker(): Promise<void> {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  const runs = [...activeRuns.values()];
  activeRuns.clear();
  if (runs.length > 0) {
    await Promise.allSettled(runs);
  }

  closeTaskQueue();
  runtime = null;
}

export function isProactiveTaskWorkerRunning(): boolean {
  return pollTimer !== null;
}
