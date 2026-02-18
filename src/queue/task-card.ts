import type { TaskPriority } from "./tasks.js";

const DISCORD_MAX_CONTENT = 2000;
const RESULT_MAX_CHARS = 1400;

function toTitleCase(input: string): string {
  if (!input) {
    return input;
  }
  return input.slice(0, 1).toUpperCase() + input.slice(1);
}

function truncate(input: string, maxChars: number): string {
  if (input.length <= maxChars) {
    return input;
  }
  return `${input.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function fitDiscord(content: string): string {
  if (content.length <= DISCORD_MAX_CONTENT) {
    return content;
  }
  return truncate(content, DISCORD_MAX_CONTENT);
}

export function buildQueuedTaskCard(params: {
  id: number;
  summary: string;
  priority: TaskPriority;
}): string {
  const text = [
    `📋 Queued #${params.id}: ${params.summary}`,
    `⏳ Priority: ${toTitleCase(params.priority)}`,
  ].join("\n");
  return fitDiscord(text);
}

export function buildWorkingTaskCard(params: { id: number; summary: string }): string {
  const text = [`📋 #${params.id}: ${params.summary}`, "🔄 Working..."];
  return fitDiscord(text.join("\n"));
}

export function buildCompletedTaskCard(params: {
  id: number;
  summary: string;
  result: string;
  mentionUserId?: string | null;
}): string {
  const resultBody = truncate(params.result.trim(), RESULT_MAX_CHARS);
  const mention = params.mentionUserId ? `<@${params.mentionUserId}> ` : "";
  const text = [
    `📋 #${params.id}: ${params.summary}`,
    "✅ Done",
    "",
    `${mention}${resultBody}`.trim(),
  ].join("\n");
  return fitDiscord(text);
}

export function buildFailedTaskCard(params: {
  id: number;
  summary: string;
  error: string;
}): string {
  const reason = truncate(params.error.trim(), 500);
  const text = [
    `📋 #${params.id}: ${params.summary}`,
    `❌ Failed: ${reason || "Unknown error"}`,
    "🔄 Retry? React with 🔄",
  ].join("\n");
  return fitDiscord(text);
}
