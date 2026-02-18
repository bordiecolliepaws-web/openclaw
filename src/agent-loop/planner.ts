import type {
  AnthropicClientLike,
  AnthropicContentBlock,
  TaskStep,
  TaskStepType,
} from "./types.js";

const PLANNER_MAX_TOKENS = 1_200;

function extractText(content: AnthropicContentBlock[]): string {
  return content
    .map((block) => {
      const type = block.type;
      if (type !== "text") {
        return "";
      }
      return typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function normalizeStepType(raw: unknown): TaskStepType {
  if (typeof raw !== "string") {
    return "think";
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "think" ||
    normalized === "search" ||
    normalized === "code" ||
    normalized === "write" ||
    normalized === "summarize"
  ) {
    return normalized;
  }
  return "think";
}

function parseJsonPayload(raw: string): unknown {
  const direct = raw.trim();
  if (!direct) {
    return null;
  }
  try {
    return JSON.parse(direct);
  } catch {}

  const fenced = direct.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  if (fenced) {
    try {
      return JSON.parse(fenced.trim());
    } catch {}
  }

  const start = direct.indexOf("{");
  const end = direct.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    try {
      return JSON.parse(direct.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function coercePlan(raw: unknown, maxSteps: number): TaskStep[] {
  const stepsRaw = (() => {
    if (Array.isArray(raw)) {
      return raw;
    }
    if (raw && typeof raw === "object") {
      const candidate = (raw as { steps?: unknown }).steps;
      if (Array.isArray(candidate)) {
        return candidate;
      }
    }
    return [];
  })();
  const clipped = stepsRaw.slice(0, Math.max(1, maxSteps));
  const coerced: TaskStep[] = [];
  for (const [idx, entry] of clipped.entries()) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const description = String((entry as { description?: unknown }).description ?? "").trim();
    if (!description) {
      continue;
    }
    coerced.push({
      id: idx + 1,
      description,
      type: normalizeStepType((entry as { type?: unknown }).type),
      status: "pending",
    });
  }
  return coerced;
}

function buildFallbackPlan(userMessage: string, maxSteps: number): TaskStep[] {
  const intro = userMessage.trim().slice(0, 220);
  const fallback: TaskStep[] = [
    {
      id: 1,
      description: intro
        ? `Understand the request and constraints: "${intro}".`
        : "Understand the request and constraints.",
      type: "think",
      status: "pending",
    },
    {
      id: 2,
      description: "Produce the most useful response for the user.",
      type: "write",
      status: "pending",
    },
  ];
  return fallback.slice(0, Math.max(1, maxSteps));
}

export async function planTask(params: {
  anthropic: AnthropicClientLike;
  model: string;
  userMessage: string;
  maxSteps: number;
}): Promise<TaskStep[]> {
  try {
    const response = await params.anthropic.messages.create({
      model: params.model,
      max_tokens: PLANNER_MAX_TOKENS,
      system:
        "You are a task planner for an autonomous coding/research assistant. " +
        'Return only JSON with shape {"steps":[{"description":"...","type":"think|search|code|write|summarize"}]}. ' +
        "Keep the plan practical, with concise actionable steps.",
      messages: [
        {
          role: "user",
          content:
            `User request:\n${params.userMessage}\n\n` +
            `Create at most ${Math.max(1, params.maxSteps)} steps. Return JSON only.`,
        },
      ],
    });
    const text = extractText(response.content);
    const parsed = parseJsonPayload(text);
    const plan = coercePlan(parsed, params.maxSteps);
    if (plan.length > 0) {
      return plan;
    }
  } catch {}
  return buildFallbackPlan(params.userMessage, params.maxSteps);
}
