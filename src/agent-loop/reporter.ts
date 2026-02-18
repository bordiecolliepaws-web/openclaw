import type { RequestClient } from "@buape/carbon";
import type { AgentLoopReporter, AgentTask, StepResult, TaskStep } from "./types.js";
import { sendMessageDiscord } from "../discord/send.outbound.js";

function stepEmoji(step: TaskStep): string {
  if (step.type === "search") {
    return "🔍";
  }
  if (step.type === "code") {
    return "🛠️";
  }
  if (step.type === "write") {
    return "✍️";
  }
  if (step.type === "summarize") {
    return "📊";
  }
  return "🧠";
}

function formatPlan(task: AgentTask): string {
  const lines = task.plan.map((step) => `${step.id}. ${step.description}`);
  return lines.join("\n");
}

function formatStepDone(step: TaskStep, result: StepResult): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const summary = result.output.trim();
  if (!summary) {
    return `✅ Step ${step.id} completed in ${seconds}s.`;
  }
  return `✅ Step ${step.id} completed in ${seconds}s.\n${summary}`;
}

export function createDiscordAgentReporter(params: {
  channelId: string;
  token: string;
  accountId: string;
  rest: RequestClient;
}): AgentLoopReporter {
  const send = async (text: string) => {
    try {
      await sendMessageDiscord(`channel:${params.channelId}`, text, {
        token: params.token,
        rest: params.rest,
        accountId: params.accountId,
      });
    } catch {
      // Best-effort reporting. Agent loop should continue if reporting fails.
    }
  };

  return {
    onTaskStarted: async (task) => {
      await send(`🤖 Starting task \`${task.id}\``);
    },
    onPlanning: async () => {
      await send("📊 Planning the task...");
    },
    onPlanReady: async (task) => {
      await send(`📋 Plan ready (${task.plan.length} steps):\n${formatPlan(task)}`);
    },
    onStepStarted: async (task, step) => {
      await send(`${stepEmoji(step)} Step ${step.id}/${task.plan.length}: ${step.description}`);
    },
    onStepCompleted: async (_task, step, result) => {
      await send(formatStepDone(step, result));
    },
    onStepFailed: async (_task, step, errorText) => {
      await send(`❌ Step ${step.id} failed: ${errorText}`);
    },
    onFinal: async (_task, finalText) => {
      await send(`✅ Final result:\n${finalText}`);
    },
    onFailed: async (_task, errorText) => {
      await send(`⚠️ Agent loop failed: ${errorText}`);
    },
  };
}
