import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { readStringParam } from "../../agents/tools/common.js";
import type { ChannelId, ChannelThreadingAdapter, ChannelThreadingToolContext } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { OutboundSessionRoute, ResolveOutboundSessionRouteParams } from "./outbound-session.js";
import type { ResolvedMessagingTarget } from "./target-resolver.js";

const TELEGRAM_NUMERIC_PEER_ID_RE = /^-?\d+$/;

type ResolveAutoThreadId = NonNullable<ChannelThreadingAdapter["resolveAutoThreadId"]>;

export function resolveAndApplyOutboundThreadId(
  actionParams: Record<string, unknown>,
  context: {
    cfg: PlayerOneConfig;
    to: string;
    accountId?: string | null;
    toolContext?: ChannelThreadingToolContext;
    resolveAutoThreadId?: ResolveAutoThreadId;
  },
): string | undefined {
  const threadId = readStringParam(actionParams, "threadId");
  const resolved =
    threadId ??
    context.resolveAutoThreadId?.({
      cfg: context.cfg,
      accountId: context.accountId,
      to: context.to,
      toolContext: context.toolContext,
      replyToId: readStringParam(actionParams, "replyTo"),
    });
  if (resolved && !actionParams.threadId) {
    actionParams.threadId = resolved;
  }
  return resolved ?? undefined;
}

export async function prepareOutboundMirrorRoute(params: {
  cfg: PlayerOneConfig;
  channel: ChannelId;
  to: string;
  actionParams: Record<string, unknown>;
  accountId?: string | null;
  toolContext?: ChannelThreadingToolContext;
  agentId?: string;
  dryRun?: boolean;
  resolvedTarget?: ResolvedMessagingTarget;
  resolveAutoThreadId?: ResolveAutoThreadId;
  resolveOutboundSessionRoute: (params: ResolveOutboundSessionRouteParams) => Promise<OutboundSessionRoute | null>;
  ensureOutboundSessionEntry: (params: {
    cfg: PlayerOneConfig;
    agentId: string;
    channel: ChannelId;
    accountId?: string | null;
    route: OutboundSessionRoute;
  }) => Promise<void>;
}): Promise<{
  resolvedThreadId?: string;
  outboundRoute: OutboundSessionRoute | null;
}> {
  const replyToId = readStringParam(params.actionParams, "replyTo");
  const resolvedThreadId = resolveAndApplyOutboundThreadId(params.actionParams, {
    cfg: params.cfg,
    to: params.to,
    accountId: params.accountId,
    toolContext: params.toolContext,
    resolveAutoThreadId: params.resolveAutoThreadId,
  });
  const fallbackAgentId = params.agentId?.trim() || resolveDefaultAgentId(params.cfg);
  const outboundRoute = !params.dryRun
    ? await params.resolveOutboundSessionRoute({
        cfg: params.cfg,
        channel: params.channel,
        agentId: fallbackAgentId,
        accountId: params.accountId,
        target: params.to,
        resolvedTarget: params.resolvedTarget,
        replyToId,
        threadId: resolvedThreadId,
      })
    : null;
  const deferTelegramHandleEntry =
    params.channel === "telegram" &&
    outboundRoute?.peer.kind === "direct" &&
    !TELEGRAM_NUMERIC_PEER_ID_RE.test(outboundRoute.peer.id.trim());
  if (outboundRoute && !params.dryRun && !deferTelegramHandleEntry) {
    const routeAgentId = outboundRoute.agentId ?? fallbackAgentId;
    await params.ensureOutboundSessionEntry({
      cfg: params.cfg,
      agentId: routeAgentId,
      channel: params.channel,
      accountId: params.accountId,
      route: outboundRoute,
    });
  }
  if (outboundRoute && !params.dryRun) {
    params.actionParams.__sessionKey = outboundRoute.sessionKey;
  }
  const effectiveAgentId = outboundRoute?.agentId ?? params.agentId;
  if (effectiveAgentId) {
    params.actionParams.__agentId = effectiveAgentId;
  }
  return {
    resolvedThreadId,
    outboundRoute,
  };
}
