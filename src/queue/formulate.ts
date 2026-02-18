import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import type { TaskEffort, TaskPriority } from "./tasks.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { DEFAULT_AGENT_WORKSPACE_DIR } from "../agents/workspace.js";
import { logVerbose } from "../globals.js";

export type FormulatedTaskSpec = {
  summary: string;
  spec: string;
  priority: TaskPriority;
  effort: TaskEffort;
  tags: string[];
  raw: string;
};

const ALLOWED_PRIORITIES = new Set<TaskPriority>(["low", "normal", "high", "urgent"]);
const ALLOWED_EFFORT = new Set<TaskEffort>(["quick", "medium", "heavy"]);

const FORMULATOR_SYSTEM_PROMPT = [
  "The user sent a message that has been classified as a queued task.",
  "Your job is to formulate a clear task specification and NOT execute it.",
  "Do not call tools, do not browse, and do not perform the task.",
  "Return strict JSON only, with no markdown fences.",
].join("\n");

export function buildTaskFormulatorPrompt(params: { message: string; context?: string }): string {
  const contextBlock = params.context?.trim()
    ? `Additional context:\n${params.context.trim()}\n\n`
    : "";

  return [
    `${contextBlock}User request:\n${params.message.trim()}`,
    "",
    "Respond with this JSON structure:",
    "{",
    '  "summary": "1-line user-facing summary",',
    '  "spec": "Detailed instructions for a worker to execute this task. Include all necessary context, constraints, expected output format, and any relevant background. The worker will not have access to conversation history.",',
    '  "priority": "low|normal|high|urgent",',
    '  "effort": "quick|medium|heavy",',
    '  "tags": ["research", "coding"]',
    "}",
  ].join("\n");
}

function asText(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of raw) {
    const tag = asText(entry).trim().toLowerCase();
    if (!tag || out.includes(tag)) {
      continue;
    }
    out.push(tag.slice(0, 40));
    if (out.length >= 12) {
      break;
    }
  }
  return out;
}

function extractJsonCandidate(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return candidate.slice(start, end + 1);
  }
  return candidate;
}

function parseFormulatedTask(raw: string): FormulatedTaskSpec | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(extractJsonCandidate(raw)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const summary = asText(parsed.summary).trim();
  const spec = asText(parsed.spec).trim();
  const priorityRaw = asText(parsed.priority, "normal").trim().toLowerCase() as TaskPriority;
  const effortRaw = asText(parsed.effort, "medium").trim().toLowerCase() as TaskEffort;

  if (!summary || !spec) {
    return null;
  }

  return {
    summary,
    spec,
    priority: ALLOWED_PRIORITIES.has(priorityRaw) ? priorityRaw : "normal",
    effort: ALLOWED_EFFORT.has(effortRaw) ? effortRaw : "medium",
    tags: sanitizeTags(parsed.tags),
    raw,
  };
}

export async function formulateQueuedTask(params: {
  cfg: OpenClawConfig;
  agentId: string;
  message: string;
  context?: string;
  timeoutMs?: number;
}): Promise<FormulatedTaskSpec | null> {
  const text = params.message.trim();
  if (!text) {
    return null;
  }

  const sessionId = `queue-formulate-${crypto.randomUUID()}`;
  const runId = `queue-formulate-run-${crypto.randomUUID()}`;
  const workspaceDir =
    resolveAgentWorkspaceDir(params.cfg, params.agentId) ?? DEFAULT_AGENT_WORKSPACE_DIR;
  const agentDir = resolveAgentDir(params.cfg, params.agentId);
  const timeoutMs = Math.max(1000, params.timeoutMs ?? 45_000);

  let tempDir = "";
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-queue-formulate-"));
    const sessionFile = path.join(tempDir, "session.jsonl");

    const result = await runEmbeddedPiAgent({
      sessionId,
      sessionKey: `queue:formulate:${sessionId}`,
      agentId: params.agentId,
      sessionFile,
      workspaceDir,
      agentDir,
      config: params.cfg,
      prompt: buildTaskFormulatorPrompt({
        message: text,
        context: params.context,
      }),
      extraSystemPrompt: FORMULATOR_SYSTEM_PROMPT,
      disableTools: true,
      thinkLevel: "off",
      reasoningLevel: "off",
      verboseLevel: "off",
      timeoutMs,
      runId,
    });

    const raw =
      result.payloads
        ?.map((payload) => payload.text?.trim())
        .filter(Boolean)
        .join("\n") ?? "";

    if (!raw) {
      return null;
    }

    return parseFormulatedTask(raw);
  } catch (err) {
    logVerbose(`queue formulate failed: ${String(err)}`);
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
