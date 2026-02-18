import type { Client } from "@buape/carbon";
import type { HistoryEntry } from "../../auto-reply/reply/history.js";
import type { ReplyToMode } from "../../config/config.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { DiscordGuildEntryResolved } from "./allow-list.js";
import type { DiscordMessageEvent, DiscordMessageHandler } from "./listeners.js";
import { hasControlCommand } from "../../auto-reply/command-detection.js";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "../../auto-reply/inbound-debounce.js";
import { loadConfig } from "../../config/config.js";
import { danger, logVerbose } from "../../globals.js";
import {
  buildConversationKey,
  buildQueuedTaskCard,
  cancelTask,
  classifyWithTriage,
  createTask,
  enqueueMessage,
  formulateQueuedTask,
  initTaskQueue,
  listTasks,
  markTaskFailed,
  reprioritizeTask,
  setTaskAckMessageId,
} from "../../queue/index.js";
import { sendMessageDiscord } from "../send.outbound.js";
import { preflightDiscordMessage } from "./message-handler.preflight.js";
import { processDiscordMessage } from "./message-handler.process.js";
import { resolveDiscordMessageText } from "./message-utils.js";

type LoadedConfig = ReturnType<typeof loadConfig>;
type DiscordConfig = NonNullable<
  import("../../config/config.js").OpenClawConfig["channels"]
>["discord"];

export function createDiscordMessageHandler(params: {
  cfg: LoadedConfig;
  discordConfig: DiscordConfig;
  accountId: string;
  token: string;
  runtime: RuntimeEnv;
  botUserId?: string;
  guildHistories: Map<string, HistoryEntry[]>;
  historyLimit: number;
  mediaMaxBytes: number;
  textLimit: number;
  replyToMode: ReplyToMode;
  dmEnabled: boolean;
  groupDmEnabled: boolean;
  groupDmChannels?: Array<string | number>;
  allowFrom?: Array<string | number>;
  guildEntries?: Record<string, DiscordGuildEntryResolved>;
}): DiscordMessageHandler {
  const groupPolicy = params.discordConfig?.groupPolicy ?? "open";
  const ackReactionScope = params.cfg.messages?.ackReactionScope ?? "group-mentions";
  const debounceMs = resolveInboundDebounceMs({ cfg: params.cfg, channel: "discord" });

  const normalizeCtxMessage = <T extends { baseText: string; messageText: string }>(
    ctx: T,
    message: string,
  ): T => {
    const normalized = message.trim();
    if (!normalized || normalized === ctx.baseText) {
      return ctx;
    }
    return {
      ...ctx,
      baseText: normalized,
      messageText: normalized,
    };
  };

  const sendChannelText = async (
    ctx: Awaited<ReturnType<typeof preflightDiscordMessage>>,
    text: string,
  ) => {
    if (!ctx) {
      return;
    }
    await sendMessageDiscord(`channel:${ctx.message.channelId}`, text, {
      token: params.token,
      rest: ctx.client.rest,
      accountId: params.accountId,
    });
  };

  const handleQueueControlCommand = async (
    ctx: Awaited<ReturnType<typeof preflightDiscordMessage>>,
    cfg: LoadedConfig,
  ): Promise<boolean> => {
    if (!ctx || !ctx.commandAuthorized) {
      return false;
    }

    const text = ctx.baseText.trim();
    if (!text || /^queue:/i.test(text) || /^now:/i.test(text)) {
      return false;
    }

    const listMatch = /^queue\s+list(?:\s+(\d+))?$/i.exec(text);
    const cancelMatch = /^queue\s+cancel\s+(\d+)$/i.exec(text);
    const priorityMatch = /^queue\s+priority\s+(\d+)\s+(low|normal|high|urgent)$/i.exec(text);
    if (!listMatch && !cancelMatch && !priorityMatch) {
      return false;
    }

    try {
      initTaskQueue(cfg.inboxQueue?.dbPath);
      if (listMatch) {
        const limit = Number(listMatch[1] ?? "10");
        const tasks = listTasks({ limit: Number.isFinite(limit) ? limit : 10 });
        if (tasks.length === 0) {
          await sendChannelText(ctx, "📋 Queue is empty.");
          return true;
        }
        const lines = tasks.map(
          (task) =>
            `#${task.id} [${task.status}/${task.priority}] ${task.summary.slice(0, 120).trim()}`,
        );
        await sendChannelText(ctx, `📋 Tasks\n${lines.join("\n")}`);
        return true;
      }

      if (cancelMatch) {
        const taskId = Number(cancelMatch[1]);
        const ok = cancelTask(taskId);
        await sendChannelText(
          ctx,
          ok ? `✅ Cancelled task #${taskId}.` : `⚠️ Unable to cancel #${taskId}.`,
        );
        return true;
      }

      if (priorityMatch) {
        const taskId = Number(priorityMatch[1]);
        const priority = priorityMatch[2].toLowerCase() as "low" | "normal" | "high" | "urgent";
        const ok = reprioritizeTask(taskId, priority);
        await sendChannelText(
          ctx,
          ok
            ? `✅ Updated task #${taskId} priority to ${priority}.`
            : `⚠️ Unable to reprioritize #${taskId}.`,
        );
        return true;
      }
    } catch (err) {
      await sendChannelText(ctx, `⚠️ Queue command failed: ${String(err)}`);
      return true;
    }

    return false;
  };

  const queueImmediateForProcessing = async (
    ctx: Awaited<ReturnType<typeof preflightDiscordMessage>>,
    cfg: LoadedConfig,
  ) => {
    if (!ctx) {
      return;
    }
    try {
      void sendMessageDiscord(
        `channel:${ctx.message.channelId}`,
        cfg.inboxQueue?.ackMessage || "On it — give me a moment.",
        {
          token: params.token,
          rest: ctx.client.rest,
          accountId: params.accountId,
        },
      );
      enqueueMessage(
        {
          channel: "discord",
          accountId: params.accountId,
          conversationKey: buildConversationKey({
            channel: "discord",
            accountId: params.accountId,
            targetId: ctx.message.channelId,
            threadId: ctx.threadChannel?.id ?? undefined,
          }),
          body: ctx.messageText,
          rawBody: ctx.baseText,
          senderId: ctx.sender.id,
          senderName: ctx.sender.name ?? undefined,
          senderUsername: ctx.sender.tag ?? undefined,
          from: `discord:${ctx.sender.id}`,
          to: `channel:${ctx.message.channelId}`,
          sessionKey: ctx.route.sessionKey,
          messageId: ctx.message.id,
          timestamp: Date.parse(ctx.message.timestamp) || Date.now(),
          isGroup: !ctx.isDirectMessage,
          wasMentioned: ctx.wasMentioned,
          guildId: ctx.data.guild_id ?? undefined,
          channelId: ctx.message.channelId,
          threadId: ctx.threadChannel?.id ?? undefined,
        },
        ctx,
      );
    } catch (err) {
      // Graceful degradation: preserve current direct-processing behavior.
      logVerbose(`discord inbox queue degraded to IMMEDIATE: ${String(err)}`);
      await processDiscordMessage(ctx);
    }
  };

  const queueAsTaskCard = async (
    ctx: Awaited<ReturnType<typeof preflightDiscordMessage>>,
    cfg: LoadedConfig,
    triage: Awaited<ReturnType<typeof classifyWithTriage>>,
  ): Promise<boolean> => {
    if (!ctx) {
      return false;
    }

    try {
      initTaskQueue(cfg.inboxQueue?.dbPath);
    } catch (err) {
      logVerbose(`discord smart queue db unavailable, fallback immediate: ${String(err)}`);
      return false;
    }

    const formulated = await formulateQueuedTask({
      cfg,
      agentId: ctx.route.agentId,
      message: ctx.messageText,
      context: [
        `Channel: discord:${ctx.message.channelId}`,
        `Sender: ${ctx.sender.id}`,
        `Session: ${ctx.route.sessionKey}`,
      ].join("\n"),
    });

    if (!formulated) {
      logVerbose("discord smart queue formulate failed, fallback immediate");
      return false;
    }

    const channelId = ctx.threadChannel?.id ?? ctx.message.channelId;
    const task = createTask({
      summary: formulated.summary,
      spec: formulated.spec,
      priority: formulated.priority,
      effort: formulated.effort,
      tags: formulated.tags,
      originChannel: `discord:${channelId}`,
      originMessageId: ctx.message.id,
      originSessionKey: ctx.route.sessionKey,
      userId: ctx.sender.id,
      userMessage: ctx.messageText,
      context: JSON.stringify({
        accountId: params.accountId,
        channelId,
        agentId: ctx.route.agentId,
        triage: {
          source: triage.source,
          confidence: triage.confidence,
        },
      }),
    });

    try {
      const sent = await sendMessageDiscord(`channel:${channelId}`, buildQueuedTaskCard(task), {
        token: params.token,
        rest: ctx.client.rest,
        accountId: params.accountId,
      });
      if (sent.messageId) {
        setTaskAckMessageId(task.id, sent.messageId);
      }
      return true;
    } catch (err) {
      markTaskFailed(task.id, `failed to post task card: ${String(err)}`);
      logVerbose(`discord smart queue task card send failed: ${String(err)}`);
      return false;
    }
  };

  const handleInboxQueuePath = async (ctx: Awaited<ReturnType<typeof preflightDiscordMessage>>) => {
    if (!ctx) {
      return;
    }

    const cfg = loadConfig();

    if (await handleQueueControlCommand(ctx, cfg)) {
      return;
    }

    const triage = await classifyWithTriage({
      message: ctx.baseText,
      config: cfg.inboxQueue?.triage,
    });
    const normalizedCtx = normalizeCtxMessage(ctx, triage.message);

    if (triage.classification === "queue") {
      const queued = await queueAsTaskCard(normalizedCtx, cfg, triage);
      if (queued) {
        return;
      }
      // Graceful degradation: fall through to immediate processing path.
    }

    await queueImmediateForProcessing(normalizedCtx, cfg);
  };

  const debouncer = createInboundDebouncer<{ data: DiscordMessageEvent; client: Client }>({
    debounceMs,
    buildKey: (entry) => {
      const message = entry.data.message;
      const authorId = entry.data.author?.id;
      if (!message || !authorId) {
        return null;
      }
      const channelId = message.channelId;
      if (!channelId) {
        return null;
      }
      return `discord:${params.accountId}:${channelId}:${authorId}`;
    },
    shouldDebounce: (entry) => {
      const message = entry.data.message;
      if (!message) {
        return false;
      }
      if (message.attachments && message.attachments.length > 0) {
        return false;
      }
      const baseText = resolveDiscordMessageText(message, { includeForwarded: false });
      if (!baseText.trim()) {
        return false;
      }
      return !hasControlCommand(baseText, params.cfg);
    },
    onFlush: async (entries) => {
      const last = entries.at(-1);
      if (!last) {
        return;
      }
      if (entries.length === 1) {
        const ctx = await preflightDiscordMessage({
          ...params,
          ackReactionScope,
          groupPolicy,
          data: last.data,
          client: last.client,
        });
        if (!ctx) {
          return;
        }
        if (loadConfig().inboxQueue?.enabled === true) {
          await handleInboxQueuePath(ctx);
          return;
        }
        await processDiscordMessage(ctx);
        return;
      }
      const combinedBaseText = entries
        .map((entry) => resolveDiscordMessageText(entry.data.message, { includeForwarded: false }))
        .filter(Boolean)
        .join("\n");
      const syntheticMessage = {
        ...last.data.message,
        content: combinedBaseText,
        attachments: [],
        message_snapshots: (last.data.message as { message_snapshots?: unknown }).message_snapshots,
        messageSnapshots: (last.data.message as { messageSnapshots?: unknown }).messageSnapshots,
        rawData: {
          ...(last.data.message as { rawData?: Record<string, unknown> }).rawData,
        },
      };
      const syntheticData: DiscordMessageEvent = {
        ...last.data,
        message: syntheticMessage,
      };
      const ctx = await preflightDiscordMessage({
        ...params,
        ackReactionScope,
        groupPolicy,
        data: syntheticData,
        client: last.client,
      });
      if (!ctx) {
        return;
      }
      if (entries.length > 1) {
        const ids = entries.map((entry) => entry.data.message?.id).filter(Boolean) as string[];
        if (ids.length > 0) {
          const ctxBatch = ctx as typeof ctx & {
            MessageSids?: string[];
            MessageSidFirst?: string;
            MessageSidLast?: string;
          };
          ctxBatch.MessageSids = ids;
          ctxBatch.MessageSidFirst = ids[0];
          ctxBatch.MessageSidLast = ids[ids.length - 1];
        }
      }
      if (loadConfig().inboxQueue?.enabled === true) {
        await handleInboxQueuePath(ctx);
        return;
      }
      await processDiscordMessage(ctx);
    },
    onError: (err) => {
      params.runtime.error?.(danger(`discord debounce flush failed: ${String(err)}`));
    },
  });

  return async (data, client) => {
    try {
      await debouncer.enqueue({ data, client });
    } catch (err) {
      params.runtime.error?.(danger(`handler failed: ${String(err)}`));
    }
  };
}
