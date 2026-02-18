import type { OpenClawConfig } from "../config/config.js";
import type { DiscordMessagePreflightContext } from "../discord/monitor/message-handler.preflight.js";
import type { QueueConfig } from "../queue/types.js";
import { processDiscordMessage } from "../discord/monitor/message-handler.process.js";
import { logVerbose } from "../globals.js";
import { startProactiveTaskWorker } from "../queue/proactive-worker.js";
import { startWorker, type MessageProcessor } from "../queue/worker.js";

export function startInboxQueueWorker(cfg: OpenClawConfig): void {
  const inboxQueue = cfg.inboxQueue;
  const queueConfig: QueueConfig = {
    enabled: Boolean(inboxQueue?.enabled),
    ackMessage: inboxQueue?.ackMessage,
    ackDelayMs: inboxQueue?.ackDelayMs,
    lockTimeoutMs: inboxQueue?.lockTimeoutMs,
    maxRetries: inboxQueue?.maxRetries,
    channels: inboxQueue?.channels,
    dbPath: inboxQueue?.dbPath,
  };

  const processor: MessageProcessor = async (context, item, liveContext) => {
    logVerbose(
      `inbox queue worker: processing item ${item.id} for ${context.channel}:${context.conversationKey}`,
    );

    if (context.channel === "discord" && liveContext) {
      const discordCtx = liveContext as DiscordMessagePreflightContext;
      try {
        await processDiscordMessage(discordCtx);
      } catch (err) {
        logVerbose(`inbox queue worker: discord processor error: ${String(err)}`);
        return { success: false, error: String(err), retryable: false };
      }
    } else if (context.channel === "discord" && !liveContext) {
      logVerbose(
        `inbox queue worker: no live context for discord item ${item.id} — cannot process (message arrived before worker started?)`,
      );
      return { success: false, error: "No live context available", retryable: false };
    }

    return { success: true };
  };

  startWorker(processor, queueConfig);
  startProactiveTaskWorker(cfg);
}
