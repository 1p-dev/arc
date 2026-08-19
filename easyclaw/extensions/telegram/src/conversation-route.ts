import type { OpenClawConfig } from "openclaw/plugin-sdk/config-runtime";
import {
  resolveConfiguredBindingRoute,
  type ConfiguredBindingRouteResult,
} from "openclaw/plugin-sdk/conversation-runtime";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { isPluginOwnedSessionBindingRecord } from "openclaw/plugin-sdk/conversation-runtime";
import {
  buildAgentSessionKey,
  deriveLastRoutePolicy,
  resolveAgentRoute,
} from "openclaw/plugin-sdk/routing";
import {
  buildAgentMainSessionKey,
  resolveAgentIdFromSessionKey,
  sanitizeAgentId,
} from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  buildTelegramGroupPeerId,
  buildTelegramParentPeer,
  resolveTelegramDirectPeerId,
} from "./bot/helpers.js";

export function resolveTelegramConversationRoute(params: {
  cfg: OpenClawConfig;
  accountId: string;
  chatId: number | string;
  isGroup: boolean;
  resolvedThreadId?: number;
  replyThreadId?: number;
  senderId?: string | number | null;
  topicAgentId?: string | null;
}): {
  route: ReturnType<typeof resolveAgentRoute>;
  configuredBinding: ConfiguredBindingRouteResult["bindingResolution"];
  configuredBindingSessionKey: string;
} {
  const senderId = String(params.senderId ?? "").trim();
  const peerId = params.isGroup
    ? buildTelegramGroupPeerId(params.chatId, params.resolvedThreadId)
    : senderId
      ? resolveTelegramDirectPeerId({ chatId: params.chatId, senderId })
      : `unidentified-${crypto.randomUUID()}`;
  const parentPeer = buildTelegramParentPeer({
    isGroup: params.isGroup,
    resolvedThreadId: params.resolvedThreadId,
    chatId: params.chatId,
  });
  let route = resolveAgentRoute({
    cfg: params.cfg,
    channel: "telegram",
    accountId: params.accountId,
    peer: {
      kind: params.isGroup ? "group" : "direct",
      id: peerId,
    },
    parentPeer,
  });

  const rawTopicAgentId = params.topicAgentId?.trim();
  if (rawTopicAgentId) {
    // Preserve the configured topic agent ID so topic-bound sessions stay stable
    // even when that agent is not present in the current config snapshot.
    const topicAgentId = sanitizeAgentId(rawTopicAgentId);
    const topicSessionKey = buildAgentSessionKey({
      agentId: topicAgentId,
      channel: "telegram",
      accountId: params.accountId,
      peer: { kind: params.isGroup ? "group" : "direct", id: peerId },
      dmScope: params.cfg.session?.dmScope,
      identityLinks: params.cfg.session?.identityLinks,
    }).toLowerCase();
    const topicMainSessionKey = buildAgentMainSessionKey({
      agentId: topicAgentId,
    }).toLowerCase();
    route = {
      ...route,
      agentId: topicAgentId,
      sessionKey: topicSessionKey,
      mainSessionKey: topicMainSessionKey,
      lastRoutePolicy: deriveLastRoutePolicy({
        sessionKey: topicSessionKey,
        mainSessionKey: topicMainSessionKey,
      }),
    };
    logVerbose(
      `telegram: topic route override: topic=${params.resolvedThreadId ?? params.replyThreadId} agent=${topicAgentId} sessionKey=${route.sessionKey}`,
    );
  }

  const configuredRoute = resolveConfiguredBindingRoute({
    cfg: params.cfg,
    route,
    conversation: {
      channel: "telegram",
      accountId: params.accountId,
      conversationId: peerId,
      parentConversationId: params.isGroup ? String(params.chatId) : undefined,
    },
  });
  let configuredBinding = configuredRoute.bindingResolution;
  let configuredBindingSessionKey = configuredRoute.boundSessionKey ?? "";
  route = configuredRoute.route;

  const threadBindingConversationId =
    params.replyThreadId != null
      ? `${params.chatId}:topic:${params.replyThreadId}`
      : !params.isGroup
        ? String(params.chatId)
        : undefined;
  if (threadBindingConversationId) {
    const threadBinding = getSessionBindingService().resolveByConversation({
      channel: "telegram",
      accountId: params.accountId,
      conversationId: threadBindingConversationId,
    });
    const boundSessionKey = threadBinding?.targetSessionKey?.trim();
    if (threadBinding && boundSessionKey) {
      if (!isPluginOwnedSessionBindingRecord(threadBinding)) {
        const boundAgentId = resolveAgentIdFromSessionKey(boundSessionKey);
        // An explicit pin wins, direct messages included (operator ruling, 2026-08-19).
        //
        // #437 rebuilt the per-sender key here instead, which orphaned a pinned DM:
        // the binding stayed configured while its messages went elsewhere. Safe to
        // honour on this path specifically, because a non-group binding is keyed by
        // `conversationId = String(chatId)` and a Telegram private chat's id IS the
        // peer, so one binding can only ever address one sender.
        //
        // This does NOT generalise to configured `cfg.bindings` ACP routes, which
        // match channel + account and can legitimately cover many senders. That path
        // keeps rebuilding the per-sender key, guarded by "selects the bound agent
        // without merging two direct senders" in binding-routing.test.ts.
        const effectiveSessionKey = boundSessionKey;
        route = {
          ...route,
          sessionKey: effectiveSessionKey,
          agentId: boundAgentId,
          lastRoutePolicy: deriveLastRoutePolicy({
            sessionKey: effectiveSessionKey,
            mainSessionKey: route.mainSessionKey,
          }),
          matchedBy: "binding.channel",
        };
      }
      configuredBinding = null;
      configuredBindingSessionKey = "";
      getSessionBindingService().touch(threadBinding.bindingId);
      logVerbose(
        isPluginOwnedSessionBindingRecord(threadBinding)
          ? `telegram: plugin-bound conversation ${threadBindingConversationId}`
          : `telegram: routed via bound conversation ${threadBindingConversationId} -> ${boundSessionKey}`,
      );
    }
  }

  return {
    route,
    configuredBinding,
    configuredBindingSessionKey,
  };
}

export function resolveTelegramConversationBaseSessionKey(params: {
  cfg: OpenClawConfig;
  route: Pick<
    ReturnType<typeof resolveTelegramConversationRoute>["route"],
    "agentId" | "accountId" | "matchedBy" | "sessionKey"
  >;
  chatId: number | string;
  isGroup: boolean;
  senderId?: string | number | null;
}): string {
  return params.route.sessionKey;
}
