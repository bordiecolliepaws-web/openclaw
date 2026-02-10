import type { OpenClawConfig } from "../config/config.js";
import type { DiscordMessagePreflightContext } from "../discord/monitor/message-handler.preflight.js";
import type { QueueConfig } from "../queue/types.js";
import { processDiscordMessage } from "../discord/monitor/message-handler.process.js";
import { logVerbose } from "../globals.js";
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

  const processor: MessageProcessor = async (context, item) => {
    logVerbose(
      `inbox queue worker placeholder: processing item ${item.id} for ${context.channel}:${context.conversationKey}`,
    );

    const discordCtx = context.handlerContext as DiscordMessagePreflightContext | undefined;
    if (discordCtx) {
      try {
        await processDiscordMessage(discordCtx);
      } catch (err) {
        logVerbose(`inbox queue worker placeholder: discord processor error: ${String(err)}`);
      }
    }

    return { success: true };
  };

  startWorker(processor, queueConfig);
}
