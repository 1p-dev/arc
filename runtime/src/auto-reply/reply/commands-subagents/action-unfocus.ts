import { resolveStateDir } from "../../../config/paths.js";
import {
  listStoredThreadBindings,
  unbindStoredThreadBinding,
  type StoredThreadBindingChannel,
} from "../../../infra/channel-state-review.js";
import { getSessionBindingService } from "../../../infra/outbound/session-binding-service.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";
import type { CommandHandlerResult } from "../commands-types.js";
import { resolveMatrixConversationId, resolveMatrixParentConversationId } from "../matrix-context.js";
import {
  type SubagentsCommandContext,
  isDiscordSurface,
  isMatrixSurface,
  isTelegramSurface,
  resolveChannelAccountId,
  resolveCommandSurfaceChannel,
  resolveTelegramConversationId,
  stopWithText,
} from "./shared.js";

function parseStoredBindingTarget(raw: string): {
  channel?: StoredThreadBindingChannel;
  conversationId: string;
} {
  const trimmed = raw.trim();
  const match = /^(telegram|discord|matrix):(.+)$/i.exec(trimmed);
  if (match) {
    return {
      channel: match[1].toLowerCase() as StoredThreadBindingChannel,
      conversationId: match[2].trim(),
    };
  }
  return { conversationId: trimmed };
}

export async function handleSubagentsUnfocusAction(ctx: SubagentsCommandContext): Promise<CommandHandlerResult> {
  const { params, restTokens } = ctx;
  const isOwnerOrInternal = params.command.senderIsOwner === true || isInternalMessageChannel(params.command.channel);
  const arg = restTokens.join(" ").trim();

  if (arg && isOwnerOrInternal) {
    const stateDir = resolveStateDir();
    if (arg.toLowerCase() === "list") {
      const bindings = listStoredThreadBindings({ stateDir, cfg: params.cfg });
      if (bindings.length === 0) {
        return stopWithText("ℹ️ No stored channel bindings found.");
      }
      const lines = ["Stored channel bindings:"];
      for (const item of bindings) {
        const ownerTag = item.isKnownNonOwner ? " (non-owner)" : "";
        lines.push(
          `- ${item.channel}:${item.conversationId} -> ${item.targetSessionKey}${item.boundBy ? ` [by ${item.boundBy}${ownerTag}]` : ""}`,
        );
      }
      lines.push("", "Unbind with: /unfocus <channel>:<conversationId>");
      return stopWithText(lines.join("\n"));
    }

    const parsed = parseStoredBindingTarget(arg);
    const bindings = listStoredThreadBindings({ stateDir, cfg: params.cfg });
    const matches = bindings.filter(
      (item) => item.conversationId === parsed.conversationId && (!parsed.channel || item.channel === parsed.channel),
    );
    if (matches.length === 0) {
      return stopWithText(`ℹ️ No stored binding matched "${arg}". Run /unfocus list to see stored bindings.`);
    }
    let removedCount = 0;
    for (const match of matches) {
      const res = await unbindStoredThreadBinding({
        stateDir,
        channel: match.channel,
        accountId: match.accountId,
        conversationId: match.conversationId,
      });
      if (res.removed) {
        removedCount += 1;
      }
    }
    return stopWithText(
      removedCount > 0
        ? `✅ Unbound ${removedCount} stored binding${removedCount === 1 ? "" : "s"} for ${arg}.`
        : `ℹ️ No stored binding was removed for ${arg}.`,
    );
  }

  const channel = resolveCommandSurfaceChannel(params);
  if (channel !== "discord" && channel !== "matrix" && channel !== "telegram") {
    return stopWithText(
      isOwnerOrInternal
        ? "ℹ️ Use /unfocus list or /unfocus <channel>:<conversationId> to inspect or remove stored channel bindings."
        : "⚠️ /unfocus is only available on Discord, Matrix, and Telegram.",
    );
  }

  const accountId = resolveChannelAccountId(params);
  const bindingService = getSessionBindingService();

  const conversationId = (() => {
    if (isDiscordSurface(params)) {
      const threadId = params.ctx.MessageThreadId != null ? String(params.ctx.MessageThreadId) : "";
      return threadId.trim() || undefined;
    }
    if (isTelegramSurface(params)) {
      return resolveTelegramConversationId(params);
    }
    if (isMatrixSurface(params)) {
      return resolveMatrixConversationId({
        ctx: {
          MessageThreadId: params.ctx.MessageThreadId,
          OriginatingTo: params.ctx.OriginatingTo,
          To: params.ctx.To,
        },
        command: {
          to: params.command.to,
        },
      });
    }
    return undefined;
  })();
  const parentConversationId = (() => {
    if (!isMatrixSurface(params)) {
      return undefined;
    }
    return resolveMatrixParentConversationId({
      ctx: {
        MessageThreadId: params.ctx.MessageThreadId,
        OriginatingTo: params.ctx.OriginatingTo,
        To: params.ctx.To,
      },
      command: {
        to: params.command.to,
      },
    });
  })();

  if (!conversationId) {
    if (channel === "discord") {
      return stopWithText("⚠️ /unfocus must be run inside a Discord thread.");
    }
    if (channel === "matrix") {
      return stopWithText("⚠️ /unfocus must be run inside a Matrix thread.");
    }
    return stopWithText(
      "⚠️ /unfocus on Telegram requires a topic context in groups, or a direct-message conversation.",
    );
  }

  const binding = bindingService.resolveByConversation({
    channel,
    accountId,
    conversationId,
    ...(parentConversationId && parentConversationId !== conversationId ? { parentConversationId } : {}),
  });
  if (!binding) {
    return stopWithText(
      channel === "discord"
        ? "ℹ️ This thread is not currently focused."
        : channel === "matrix"
          ? "ℹ️ This thread is not currently focused."
          : "ℹ️ This conversation is not currently focused.",
    );
  }

  const senderId = params.command.senderId?.trim() || "";
  const boundBy = typeof binding.metadata?.boundBy === "string" ? binding.metadata.boundBy.trim() : "";
  if (!isOwnerOrInternal && boundBy && boundBy !== "system" && senderId && senderId !== boundBy) {
    return stopWithText(
      channel === "discord"
        ? `⚠️ Only ${boundBy} can unfocus this thread.`
        : channel === "matrix"
          ? `⚠️ Only ${boundBy} can unfocus this thread.`
          : `⚠️ Only ${boundBy} can unfocus this conversation.`,
    );
  }

  await bindingService.unbind({
    bindingId: binding.bindingId,
    reason: "manual",
  });
  return stopWithText(
    channel === "discord" || channel === "matrix" ? "✅ Thread unfocused." : "✅ Conversation unfocused.",
  );
}
