import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/config.js";
import type {
  AnthropicClientLike,
  AnthropicContentBlock,
  AnthropicMessage,
  AnthropicToolDefinition,
  StepResult,
  TaskStep,
} from "./types.js";
import { createWebFetchTool } from "../agents/tools/web-fetch.js";
import { createWebSearchTool } from "../agents/tools/web-search.js";

const EXECUTOR_MAX_TOKENS = 1_600;
const DEFAULT_TOOL_LOOP_LIMIT = 6;
const TOOL_OUTPUT_MAX_CHARS = 8_000;

type RunnableTool = {
  definition: AnthropicToolDefinition;
  run(input: Record<string, unknown>): Promise<string>;
};

type ParsedToolUse = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

function stringifyForModel(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncateForModel(text: string, maxChars = TOOL_OUTPUT_MAX_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n...[truncated]`;
}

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

function extractToolUses(content: AnthropicContentBlock[]): ParsedToolUse[] {
  const uses: ParsedToolUse[] = [];
  for (const block of content) {
    if (block.type !== "tool_use") {
      continue;
    }
    const id = typeof block.id === "string" ? block.id : "";
    const name = typeof block.name === "string" ? block.name : "";
    if (!id || !name) {
      continue;
    }
    const input = block.input;
    uses.push({
      id,
      name,
      input: input && typeof input === "object" ? (input as Record<string, unknown>) : {},
    });
  }
  return uses;
}

function toolResultToText(result: unknown): string {
  if (!result || typeof result !== "object") {
    return stringifyForModel(result);
  }
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return stringifyForModel(result);
  }
  const text = content
    .map((entry) => {
      if (!entry || typeof entry !== "object") {
        return "";
      }
      const type = (entry as { type?: unknown }).type;
      if (type !== "text") {
        return "";
      }
      return typeof (entry as { text?: unknown }).text === "string"
        ? ((entry as { text?: string }).text ?? "")
        : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  if (text) {
    return text;
  }
  const details = (result as { details?: unknown }).details;
  if (details !== undefined) {
    return stringifyForModel(details);
  }
  return stringifyForModel(result);
}

function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") {
    return raw as Record<string, unknown>;
  }
  return {
    type: "object",
    properties: {},
    additionalProperties: true,
  };
}

async function runExistingTool(
  tool: AnyAgentTool,
  input: Record<string, unknown>,
): Promise<string> {
  if (typeof tool.execute !== "function") {
    throw new Error(`Tool ${String(tool.name ?? "unknown")} is missing an execute() handler.`);
  }
  const result = await tool.execute(`agent-loop-${Date.now()}`, input);
  return truncateForModel(toolResultToText(result));
}

function buildRunnableTools(cfg: OpenClawConfig): Map<string, RunnableTool> {
  const map = new Map<string, RunnableTool>();

  const webSearch = createWebSearchTool({ config: cfg });
  if (webSearch) {
    map.set("web_search", {
      definition: {
        name: "web_search",
        description:
          webSearch.description ??
          "Search the web for current information and return short relevant results.",
        input_schema: normalizeInputSchema(webSearch.parameters),
      },
      run: async (input) => await runExistingTool(webSearch, input),
    });
  }

  const webFetch = createWebFetchTool({ config: cfg });
  if (webFetch) {
    map.set("web_fetch", {
      definition: {
        name: "web_fetch",
        description:
          webFetch.description ?? "Fetch a URL and extract readable text content for analysis.",
        input_schema: normalizeInputSchema(webFetch.parameters),
      },
      run: async (input) => await runExistingTool(webFetch, input),
    });
  }

  map.set("think", {
    definition: {
      name: "think",
      description:
        "Use for explicit internal planning notes. This does not perform external actions.",
      input_schema: {
        type: "object",
        properties: {
          notes: { type: "string", description: "Short reasoning or plan notes." },
        },
        required: ["notes"],
      },
    },
    run: async (input) => {
      const notes = typeof input.notes === "string" ? input.notes.trim() : stringifyForModel(input);
      return truncateForModel(`Thought captured: ${notes || "(empty)"}`);
    },
  });

  return map;
}

function buildStepPrompt(params: {
  userMessage: string;
  step: TaskStep;
  priorResults: StepResult[];
}): string {
  const recent = params.priorResults
    .slice(-4)
    .map(
      (entry) =>
        `Step ${entry.stepId} output:\n${truncateForModel(entry.output, 1_200).trim() || "(empty)"}`,
    )
    .join("\n\n");
  return [
    `Original user request:\n${params.userMessage}`,
    `Current step (${params.step.id}/${params.step.type}): ${params.step.description}`,
    recent ? `Previous step outputs:\n${recent}` : "No previous step outputs yet.",
    "Use tools when useful, then provide the final output for this step as plain text.",
  ].join("\n\n");
}

export async function executeTaskStep(params: {
  anthropic: AnthropicClientLike;
  model: string;
  cfg: OpenClawConfig;
  step: TaskStep;
  userMessage: string;
  priorResults: StepResult[];
  maxToolLoops?: number;
}): Promise<StepResult> {
  const startedAt = Date.now();
  const runnableTools = buildRunnableTools(params.cfg);
  const toolDefinitions = [...runnableTools.values()].map((entry) => entry.definition);
  const toolLoopLimit = Math.max(1, params.maxToolLoops ?? DEFAULT_TOOL_LOOP_LIMIT);

  const messages: AnthropicMessage[] = [
    {
      role: "user",
      content: buildStepPrompt({
        userMessage: params.userMessage,
        step: params.step,
        priorResults: params.priorResults,
      }),
    },
  ];

  let finalText = "";
  for (let i = 0; i < toolLoopLimit; i += 1) {
    const response = await params.anthropic.messages.create({
      model: params.model,
      max_tokens: EXECUTOR_MAX_TOKENS,
      system:
        "You are executing one step in a larger task plan. " +
        "Be concise, accurate, and complete. Use tools when needed; otherwise answer directly.",
      messages,
      tools: toolDefinitions,
      tool_choice: { type: "auto" },
    });
    const content = Array.isArray(response.content) ? response.content : [];
    const stepText = extractText(content);
    if (stepText) {
      finalText = stepText;
    }

    const toolUses = extractToolUses(content);
    if (toolUses.length === 0) {
      break;
    }

    messages.push({ role: "assistant", content });

    const toolResults: AnthropicContentBlock[] = [];
    for (const toolUse of toolUses) {
      const runner = runnableTools.get(toolUse.name);
      if (!runner) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          is_error: true,
          content: `Tool "${toolUse.name}" is not available.`,
        });
        continue;
      }
      try {
        const output = await runner.run(toolUse.input);
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          content: output,
        });
      } catch (err) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          is_error: true,
          content: `Tool "${toolUse.name}" failed: ${String(err)}`,
        });
      }
    }
    messages.push({ role: "user", content: toolResults });
  }

  const output = finalText.trim() || "Step completed without textual output.";
  return {
    stepId: params.step.id,
    output,
    durationMs: Date.now() - startedAt,
  };
}
