import { logVerbose } from "../globals.js";

export type TriageClassification = "immediate" | "queue";

type TriageSource = "override" | "model" | "fallback";

export type TriageResolution = {
  classification: TriageClassification;
  confidence: number;
  source: TriageSource;
  message: string;
  modelOutput?: string;
};

export type TriageConfig = {
  enabled?: boolean;
  model?: string;
  timeoutMs?: number;
  fallback?: "immediate";
  baseUrl?: string;
};

const DEFAULT_TRIAGE_MODEL = "ollama/llama3.2:3b";
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";

const FORCE_QUEUE_RE = /^queue:\s*/i;
const FORCE_IMMEDIATE_RE = /^now:\s*/i;

function resolveModelName(model: string): string {
  const trimmed = model.trim();
  if (trimmed.toLowerCase().startsWith("ollama/")) {
    return trimmed.slice("ollama/".length);
  }
  return trimmed;
}

function resolveOllamaBaseUrl(raw?: string): string {
  const candidate = raw?.trim() || DEFAULT_OLLAMA_BASE_URL;
  const withoutTrailingSlash = candidate.replace(/\/+$/, "");
  return withoutTrailingSlash.endsWith("/v1")
    ? withoutTrailingSlash.slice(0, -"/v1".length)
    : withoutTrailingSlash;
}

function applyForcedPrefix(rawMessage: string): {
  classification: TriageClassification;
  message: string;
} | null {
  const message = rawMessage.trimStart();
  if (FORCE_QUEUE_RE.test(message)) {
    return {
      classification: "queue",
      message: message.replace(FORCE_QUEUE_RE, "").trim(),
    };
  }
  if (FORCE_IMMEDIATE_RE.test(message)) {
    return {
      classification: "immediate",
      message: message.replace(FORCE_IMMEDIATE_RE, "").trim(),
    };
  }
  return null;
}

function parseClassification(raw: string): Pick<TriageResolution, "classification" | "confidence"> {
  const text = raw.trim();
  const hasQueue = /\bQUEUE\b/i.test(text);
  const hasImmediate = /\bIMMEDIATE\b/i.test(text);

  if (/^QUEUE\b/i.test(text)) {
    return { classification: "queue", confidence: 0.95 };
  }
  if (/^IMMEDIATE\b/i.test(text)) {
    return { classification: "immediate", confidence: 0.95 };
  }

  if (hasQueue && !hasImmediate) {
    return { classification: "queue", confidence: 0.65 };
  }
  if (hasImmediate && !hasQueue) {
    return { classification: "immediate", confidence: 0.65 };
  }

  // Uncertain defaults to IMMEDIATE by design.
  return { classification: "immediate", confidence: 0.5 };
}

function buildTriagePrompt(message: string): string {
  return [
    "Classify this chat message. Reply with exactly one word.",
    "",
    "IMMEDIATE — greetings, simple questions, quick chat, reactions,",
    "clarifications, anything that can be answered in a few seconds.",
    "",
    "QUEUE — research tasks, analysis, building/coding requests,",
    "multi-step work, anything needing web searches, file operations,",
    "or more than 30 seconds of work.",
    "",
    `Message: "${message}"`,
    "",
    "Classification:",
  ].join("\n");
}

export async function classifyWithTriage(params: {
  message: string;
  config?: TriageConfig;
}): Promise<TriageResolution> {
  const rawMessage = params.message ?? "";
  const forced = applyForcedPrefix(rawMessage);
  if (forced) {
    return {
      classification: forced.classification,
      confidence: 1,
      source: "override",
      message: forced.message,
    };
  }

  const normalizedMessage = rawMessage.trim();
  const cfg = params.config;
  const triageEnabled = cfg?.enabled ?? false;

  if (!triageEnabled) {
    return {
      classification: "immediate",
      confidence: 0.5,
      source: "fallback",
      message: normalizedMessage,
    };
  }

  const model = resolveModelName(cfg?.model || DEFAULT_TRIAGE_MODEL);
  const timeoutMs = Math.max(1, cfg?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const baseUrl = resolveOllamaBaseUrl(cfg?.baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt: buildTriagePrompt(normalizedMessage),
        stream: false,
        options: {
          temperature: 0,
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`triage http ${res.status}`);
    }

    const data = (await res.json()) as { response?: string };
    const output = typeof data.response === "string" ? data.response : "";
    const parsed = parseClassification(output);
    return {
      ...parsed,
      source: "model",
      message: normalizedMessage,
      modelOutput: output,
    };
  } catch (err) {
    logVerbose(`triage fallback to IMMEDIATE: ${String(err)}`);
    return {
      classification: "immediate",
      confidence: 0.5,
      source: "fallback",
      message: normalizedMessage,
    };
  } finally {
    clearTimeout(timeout);
  }
}
