import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OpenClawConfig } from "../config/config.js";
import type { DiscordMessagePreflightContext } from "../discord/monitor/message-handler.preflight.js";
import type {
  AgentLoopConfig,
  AgentLoopReporter,
  AgentTask,
  AnthropicClientLike,
  AnthropicContentBlock,
} from "./types.js";
import { DEFAULT_MODEL } from "../agents/defaults.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { normalizeProviderId, resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { executeTaskStep } from "./executor.js";
import { planTask } from "./planner.js";
import { createDiscordAgentReporter } from "./reporter.js";

const DEFAULT_MAX_STEPS = 10;
const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_REPORT_EVERY_STEPS = 2;
const FINALIZER_MAX_TOKENS = 1_200;

type AnthropicConstructor = new (params: {
  apiKey: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
}) => AnthropicClientLike;

let anthropicCtorPromise: Promise<AnthropicConstructor> | null = null;

function createTask(params: {
  channelId: string;
  messageId: string;
  userMessage: string;
}): AgentTask {
  const now = Date.now();
  return {
    id: `${params.messageId}-${now.toString(36)}`,
    channelId: params.channelId,
    messageId: params.messageId,
    userMessage: params.userMessage,
    status: "pending",
    plan: [],
    currentStep: 0,
    results: [],
    createdAt: now,
    updatedAt: now,
  };
}

function extractText(content: AnthropicContentBlock[]): string {
  return content
    .map((block) => {
      if (block.type !== "text") {
        return "";
      }
      return typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function normalizeLoopConfig(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  override?: Partial<AgentLoopConfig>;
}): AgentLoopConfig {
  const configured = resolveDefaultModelForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
  });
  const inferredModel =
    configured.provider === "anthropic" && configured.model.trim()
      ? configured.model
      : DEFAULT_MODEL;
  return {
    maxSteps: Math.max(1, params.override?.maxSteps ?? DEFAULT_MAX_STEPS),
    maxDurationMs: Math.max(30_000, params.override?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS),
    reportEveryNSteps: Math.max(
      1,
      params.override?.reportEveryNSteps ?? DEFAULT_REPORT_EVERY_STEPS,
    ),
    model: params.override?.model?.trim() || inferredModel,
  };
}

function resolveAnthropicProviderConfig(cfg: OpenClawConfig): {
  baseUrl?: string;
  headers?: Record<string, string>;
} {
  const providers = cfg.models?.providers ?? {};
  for (const [provider, entry] of Object.entries(providers)) {
    if (normalizeProviderId(provider) !== "anthropic") {
      continue;
    }
    const candidate = entry as { baseUrl?: unknown; headers?: unknown };
    const baseUrl = typeof candidate.baseUrl === "string" ? candidate.baseUrl.trim() : "";
    const headers =
      candidate.headers && typeof candidate.headers === "object"
        ? (candidate.headers as Record<string, string>)
        : undefined;
    return {
      baseUrl: baseUrl || undefined,
      headers,
    };
  }
  return {};
}

async function loadAnthropicConstructor(): Promise<AnthropicConstructor> {
  if (!anthropicCtorPromise) {
    anthropicCtorPromise = (async () => {
      const require = createRequire(import.meta.url);
      const piAiPackagePath = require.resolve("@mariozechner/pi-ai/package.json");
      const sdkPath = require.resolve("@anthropic-ai/sdk", {
        paths: [path.dirname(piAiPackagePath)],
      });
      const sdkModule = (await import(pathToFileURL(sdkPath).href)) as Record<string, unknown>;
      const ctor = (sdkModule.default ?? sdkModule.Anthropic) as unknown;
      if (typeof ctor !== "function") {
        throw new Error("Failed to load Anthropic SDK constructor.");
      }
      return ctor as AnthropicConstructor;
    })();
  }
  return await anthropicCtorPromise;
}

async function createAnthropicClient(cfg: OpenClawConfig): Promise<AnthropicClientLike> {
  const auth = await resolveApiKeyForProvider({
    provider: "anthropic",
    cfg,
  });
  const apiKey = auth.apiKey?.trim();
  if (!apiKey) {
    throw new Error("No Anthropic API key resolved.");
  }
  const providerConfig = resolveAnthropicProviderConfig(cfg);
  const Anthropic = await loadAnthropicConstructor();
  return new Anthropic({
    apiKey,
    ...(providerConfig.baseUrl ? { baseURL: providerConfig.baseUrl } : {}),
    ...(providerConfig.headers ? { defaultHeaders: providerConfig.headers } : {}),
  });
}

async function reportSafely(reporterCall: (() => Promise<void> | void) | undefined): Promise<void> {
  if (!reporterCall) {
    return;
  }
  try {
    await reporterCall();
  } catch {
    // Reporting must never break execution.
  }
}

function buildFallbackFinalText(task: AgentTask, errorText?: string): string {
  const partial = task.results
    .map((entry) => `Step ${entry.stepId}:\n${entry.output.trim() || "(empty)"}`)
    .join("\n\n")
    .trim();
  if (partial) {
    if (errorText) {
      return `Partial results (task ended early: ${errorText}):\n\n${partial}`;
    }
    return partial;
  }
  if (errorText) {
    return `I could not complete the task: ${errorText}`;
  }
  return "No output was produced.";
}

async function buildFinalText(params: {
  anthropic: AnthropicClientLike;
  model: string;
  task: AgentTask;
  errorText?: string;
}): Promise<string> {
  const fallback = buildFallbackFinalText(params.task, params.errorText);
  if (params.task.results.length === 0) {
    return fallback;
  }
  try {
    const stepSummaries = params.task.results
      .map((entry) => `Step ${entry.stepId} result:\n${entry.output}`)
      .join("\n\n");
    const response = await params.anthropic.messages.create({
      model: params.model,
      max_tokens: FINALIZER_MAX_TOKENS,
      system:
        "You are producing a final user-facing answer from completed task-step outputs. " +
        "Be concise and actionable.",
      messages: [
        {
          role: "user",
          content:
            `Original user request:\n${params.task.userMessage}\n\n` +
            (params.errorText ? `Execution note: ${params.errorText}\n\n` : "") +
            `Step outputs:\n${stepSummaries}\n\n` +
            "Write the final response for the user.",
        },
      ],
    });
    const text = extractText(response.content);
    return text || fallback;
  } catch {
    return fallback;
  }
}

export async function runAgentLoop(params: {
  cfg: OpenClawConfig;
  channelId: string;
  messageId: string;
  userMessage: string;
  reporter: AgentLoopReporter;
  agentId?: string;
  config?: Partial<AgentLoopConfig>;
}): Promise<AgentTask> {
  const task = createTask({
    channelId: params.channelId,
    messageId: params.messageId,
    userMessage: params.userMessage,
  });
  const loopConfig = normalizeLoopConfig({
    cfg: params.cfg,
    agentId: params.agentId,
    override: params.config,
  });

  await reportSafely(() => params.reporter.onTaskStarted?.(task));

  let anthropic: AnthropicClientLike;
  try {
    anthropic = await createAnthropicClient(params.cfg);
  } catch (err) {
    task.status = "failed";
    task.updatedAt = Date.now();
    const errorText = String(err);
    await reportSafely(() => params.reporter.onFailed?.(task, errorText));
    await reportSafely(() =>
      params.reporter.onFinal?.(
        task,
        `I could not start the loop because auth/model setup failed: ${errorText}`,
      ),
    );
    return task;
  }

  task.status = "planning";
  task.updatedAt = Date.now();
  await reportSafely(() => params.reporter.onPlanning?.(task));

  task.plan = await planTask({
    anthropic,
    model: loopConfig.model,
    userMessage: params.userMessage,
    maxSteps: loopConfig.maxSteps,
  });
  task.plan = task.plan.slice(0, loopConfig.maxSteps);
  task.updatedAt = Date.now();
  await reportSafely(() => params.reporter.onPlanReady?.(task));

  task.status = "executing";
  task.updatedAt = Date.now();

  let failureText: string | undefined;
  for (let index = 0; index < task.plan.length; index += 1) {
    const elapsed = Date.now() - task.createdAt;
    if (elapsed >= loopConfig.maxDurationMs) {
      failureText = `timed out after ${(loopConfig.maxDurationMs / 1000).toFixed(0)}s`;
      break;
    }

    const step = task.plan[index];
    task.currentStep = step.id;
    step.status = "running";
    task.updatedAt = Date.now();
    await reportSafely(() => params.reporter.onStepStarted?.(task, step));

    try {
      const result = await executeTaskStep({
        anthropic,
        model: loopConfig.model,
        cfg: params.cfg,
        step,
        userMessage: params.userMessage,
        priorResults: task.results,
      });
      step.status = "done";
      step.result = result.output;
      task.results.push(result);
      task.updatedAt = Date.now();

      const completed = task.results.length;
      const isLastStep = index === task.plan.length - 1;
      if (completed % loopConfig.reportEveryNSteps === 0 || isLastStep) {
        await reportSafely(() => params.reporter.onStepCompleted?.(task, step, result));
      }
    } catch (err) {
      step.status = "failed";
      failureText = `step ${step.id} failed: ${String(err)}`;
      task.updatedAt = Date.now();
      await reportSafely(() => params.reporter.onStepFailed?.(task, step, String(err)));
      break;
    }
  }

  task.status = failureText ? "failed" : "completed";
  task.updatedAt = Date.now();
  if (failureText) {
    await reportSafely(() => params.reporter.onFailed?.(task, failureText));
  }

  const finalText = await buildFinalText({
    anthropic,
    model: loopConfig.model,
    task,
    errorText: failureText,
  });
  await reportSafely(() => params.reporter.onFinal?.(task, finalText));
  return task;
}

export async function startDiscordAgentLoop(params: {
  ctx: DiscordMessagePreflightContext;
  token: string;
  accountId: string;
}): Promise<AgentTask> {
  const reporter = createDiscordAgentReporter({
    channelId: params.ctx.message.channelId,
    token: params.token,
    accountId: params.accountId,
    rest: params.ctx.client.rest,
  });
  return await runAgentLoop({
    cfg: params.ctx.cfg,
    channelId: params.ctx.message.channelId,
    messageId: params.ctx.message.id,
    userMessage: params.ctx.messageText || params.ctx.baseText || "",
    reporter,
    agentId: params.ctx.route.agentId,
  });
}
