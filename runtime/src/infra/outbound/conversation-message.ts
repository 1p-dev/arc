import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { normalizeChannelId } from "../../channels/plugins/index.js";
import { loadConfig } from "../../config/config.js";
import { resolveOutboundChannelPlugin } from "./channel-resolution.js";
import { sendMessage, type MessageSendParams, type MessageSendResult } from "./message.js";
import { ensureOutboundSessionEntry, resolveOutboundSessionRoute } from "./outbound-session.js";
import { resolveOutboundTarget } from "./targets.js";

/**
 * Send a human-visible channel message as a durable turn in the channel's
 * canonical agent session. Plugin runtimes expose this function, not the raw
 * transport helper, so replies always continue the conversation.
 */
type ConversationMessageDependencies = {
  loadConfig: typeof loadConfig;
  normalizeChannelId: typeof normalizeChannelId;
  resolveOutboundChannelPlugin: typeof resolveOutboundChannelPlugin;
  resolveOutboundTarget: typeof resolveOutboundTarget;
  resolveSessionAgentId: typeof resolveSessionAgentId;
  resolveOutboundSessionRoute: typeof resolveOutboundSessionRoute;
  ensureOutboundSessionEntry: typeof ensureOutboundSessionEntry;
  sendMessage: typeof sendMessage;
};

export function createConversationMessageSender(deps: ConversationMessageDependencies) {
  return async function sendConversationMessage(params: MessageSendParams): Promise<MessageSendResult> {
    const cfg = params.cfg ?? deps.loadConfig();
    const channel = deps.normalizeChannelId(params.channel);
    if (!channel) {
      throw new Error(`Unknown channel: ${params.channel}`);
    }

    const plugin = deps.resolveOutboundChannelPlugin({ channel, cfg });
    if (!plugin) {
      throw new Error(`Channel ${channel} is not available`);
    }
    let defaultAccountId: string | undefined;
    try {
      defaultAccountId = plugin.config.defaultAccountId?.(cfg);
    } catch {
      // Continue to the first configured account when a channel has no default.
    }
    const accountId = params.accountId?.trim() || defaultAccountId || plugin.config.listAccountIds(cfg)[0] || "default";
    // oxlint-disable-next-line typescript/await-thenable -- the declared type says sync, the value at run time is a promise (proven: removing it reddened the suite).
    const target = await deps.resolveOutboundTarget({
      channel,
      to: params.to,
      cfg,
      accountId,
      mode: "explicit",
    });
    if (!target.ok) {
      throw target.error;
    }

    const requestedAgentId = params.agentId?.trim() || deps.resolveSessionAgentId({ config: cfg });
    const route = await deps.resolveOutboundSessionRoute({
      cfg,
      channel,
      agentId: requestedAgentId,
      accountId,
      target: target.to,
      replyToId: params.replyToId,
      threadId: params.threadId,
    });
    if (!route) {
      throw new Error(`Unable to resolve the ${channel} conversation for ${target.to}`);
    }

    const agentId = route.agentId ?? requestedAgentId;
    await deps.ensureOutboundSessionEntry({
      cfg,
      agentId,
      channel,
      accountId,
      route,
    });
    return await deps.sendMessage({
      ...params,
      cfg,
      channel,
      accountId,
      agentId,
      mirror: {
        sessionKey: route.sessionKey,
        agentId,
        text: params.content,
        mediaUrls: params.mediaUrls ?? (params.mediaUrl ? [params.mediaUrl] : undefined),
        idempotencyKey: params.idempotencyKey,
      },
    });
  };
}

export const sendConversationMessage = createConversationMessageSender({
  loadConfig,
  normalizeChannelId,
  resolveOutboundChannelPlugin,
  resolveOutboundTarget,
  resolveSessionAgentId,
  resolveOutboundSessionRoute,
  ensureOutboundSessionEntry,
  sendMessage,
});
