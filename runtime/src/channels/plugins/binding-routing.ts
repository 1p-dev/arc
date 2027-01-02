import type { PlayerOneConfig } from "../../config/config.js";
import type { ConversationRef } from "../../infra/outbound/session-binding-service.js";
import type { ResolvedAgentRoute } from "../../routing/resolve-route.js";
import { deriveLastRoutePolicy } from "../../routing/resolve-route.js";
import { buildAgentMainSessionKey, normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveConfiguredBinding } from "./binding-registry.js";
import { ensureConfiguredBindingTargetReady } from "./binding-targets.js";
import type { ConfiguredBindingInboundSender, ConfiguredBindingResolution } from "./binding-types.js";

export type ConfiguredBindingRouteResult = {
  bindingResolution: ConfiguredBindingResolution | null;
  route: ResolvedAgentRoute;
  boundSessionKey?: string;
  boundAgentId?: string;
};

type ConfiguredBindingRouteConversationInput =
  | {
      conversation: ConversationRef;
    }
  | {
      channel: string;
      accountId: string;
      conversationId: string;
      parentConversationId?: string;
    };

function resolveConfiguredBindingConversationRef(params: ConfiguredBindingRouteConversationInput): ConversationRef {
  if ("conversation" in params) {
    return params.conversation;
  }
  return {
    channel: params.channel,
    accountId: params.accountId,
    conversationId: params.conversationId,
    parentConversationId: params.parentConversationId,
  };
}

export function resolveConfiguredBindingRoute(
  params: {
    cfg: PlayerOneConfig;
    route: ResolvedAgentRoute;
  } & ConfiguredBindingRouteConversationInput,
): ConfiguredBindingRouteResult {
  const bindingResolution =
    resolveConfiguredBinding({
      cfg: params.cfg,
      conversation: resolveConfiguredBindingConversationRef(params),
    }) ?? null;
  if (!bindingResolution) {
    return {
      bindingResolution: null,
      route: params.route,
    };
  }

  const boundSessionKey = bindingResolution.statefulTarget.sessionKey.trim();
  if (!boundSessionKey) {
    return {
      bindingResolution,
      route: params.route,
    };
  }
  const boundAgentId = resolveAgentIdFromSessionKey(boundSessionKey) || bindingResolution.statefulTarget.agentId;
  const isDirectRoute = isAccountScopedDirectSessionKey(params.route.sessionKey);
  const effectiveSessionKey = isDirectRoute
    ? rebindDirectMessageSessionKey(params.route.sessionKey, boundAgentId)
    : boundSessionKey;
  const effectiveMainSessionKey = isDirectRoute
    ? buildAgentMainSessionKey({ agentId: boundAgentId })
    : params.route.mainSessionKey;
  return {
    bindingResolution,
    boundSessionKey,
    boundAgentId,
    route: {
      ...params.route,
      sessionKey: effectiveSessionKey,
      mainSessionKey: effectiveMainSessionKey,
      agentId: boundAgentId,
      lastRoutePolicy: deriveLastRoutePolicy({
        sessionKey: effectiveSessionKey,
        mainSessionKey: effectiveMainSessionKey,
      }),
      matchedBy: "binding.channel",
    },
  };
}

function isAccountScopedDirectSessionKey(sessionKey: string): boolean {
  const parts = sessionKey.split(":");
  return (
    parts[0]?.toLowerCase() === "agent" &&
    Boolean(parts[2]?.trim()) &&
    Boolean(parts[3]?.trim()) &&
    parts[4]?.toLowerCase() === "direct" &&
    Boolean(parts[5]?.trim())
  );
}

function rebindDirectMessageSessionKey(sessionKey: string, agentId: string): string {
  return `agent:${normalizeAgentId(agentId)}:${sessionKey.split(":").slice(2).join(":")}`;
}

export async function ensureConfiguredBindingRouteReady(params: {
  cfg: PlayerOneConfig;
  bindingResolution: ConfiguredBindingResolution | null;
  inboundSender?: ConfiguredBindingInboundSender;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  return await ensureConfiguredBindingTargetReady(params);
}
