import { resolveNextRecommendedModel, resolveRunModelFallbacksOverride } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { fastModeOfAttempt } from "../../agents/fast-mode.js";
import type { ThinkLevel } from "../../agents/model-selection.js";
import { readChatAccountAt } from "../../agents/pi-embedded-runner/run/keep-account.js";
import { chatProviderOffFailure } from "../../agents/provider-off.js";
import { readOperatorDisabledProviderIds } from "../../agents/providers/switched-off.js";
import { resolveAttemptThinking } from "../../agents/thinking-resolution.js";
import type { TraceStep } from "../../canon/displacement.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { ChannelId, ChannelThreadingToolContext } from "../../channels/plugins/types.js";
import { normalizeAnyChannelId, normalizeChannelId } from "../../channels/registry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import type { TemplateContext } from "../templating.js";
import { resolveProviderScopedAuthProfile, resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
export { resolveProviderScopedAuthProfile, resolveRunAuthProfile };
import { resolveOriginMessageProvider, resolveOriginMessageTo } from "./origin-routing.js";
import type { FollowupRun } from "./queue.js";
import { resolveRunAccounts, routedAsNow, ruleOfRun } from "./run-route-accounts.js";

const BUN_FETCH_SOCKET_ERROR_RE = /socket connection was closed unexpectedly/i;

/**
 * Build provider-specific threading context for tool auto-injection.
 */
export function buildThreadingToolContext(params: {
  sessionCtx: TemplateContext;
  config: PlayerOneConfig | undefined;
  hasRepliedRef: { value: boolean } | undefined;
}): ChannelThreadingToolContext {
  const { sessionCtx, config, hasRepliedRef } = params;
  const currentMessageId = sessionCtx.MessageSidFull ?? sessionCtx.MessageSid;
  const originProvider = resolveOriginMessageProvider({
    originatingChannel: sessionCtx.OriginatingChannel,
    provider: sessionCtx.Provider,
  });
  const originTo = resolveOriginMessageTo({
    originatingTo: sessionCtx.OriginatingTo,
    to: sessionCtx.To,
  });
  if (!config) {
    return {
      currentMessageId,
    };
  }
  const rawProvider = originProvider?.trim().toLowerCase();
  if (!rawProvider) {
    return {
      currentMessageId,
    };
  }
  const provider = normalizeChannelId(rawProvider) ?? normalizeAnyChannelId(rawProvider);
  // Fallback for unrecognized/plugin channels (e.g., BlueBubbles before plugin registry init)
  const threading = provider ? getChannelPlugin(provider)?.threading : undefined;
  if (!threading?.buildToolContext) {
    const threadTs = sessionCtx.MessageThreadId != null ? String(sessionCtx.MessageThreadId) : undefined;
    return {
      currentChannelId: originTo?.trim() || undefined,
      currentChannelProvider: provider ?? (rawProvider as ChannelId),
      currentMessageId,
      currentThreadTs: threadTs || undefined,
      hasRepliedRef,
    };
  }
  const context =
    threading.buildToolContext({
      cfg: config,
      accountId: sessionCtx.AccountId,
      context: {
        Channel: originProvider,
        From: sessionCtx.From,
        To: originTo,
        ChatType: sessionCtx.ChatType,
        CurrentMessageId: currentMessageId,
        ReplyToId: sessionCtx.ReplyToId,
        ThreadLabel: sessionCtx.ThreadLabel,
        MessageThreadId: sessionCtx.MessageThreadId,
        NativeChannelId: sessionCtx.NativeChannelId,
      },
      hasRepliedRef,
    }) ?? {};
  return {
    ...context,
    currentChannelProvider: provider!, // guaranteed non-null since threading exists
    currentMessageId: context.currentMessageId ?? currentMessageId,
  };
}

export const isBunFetchSocketError = (message?: string) => Boolean(message && BUN_FETCH_SOCKET_ERROR_RE.test(message));

export const formatBunFetchSocketError = (message: string) => {
  const trimmed = message.trim();
  return [
    "⚠️ LLM connection failed. This could be due to server issues, network problems, or context length exceeded (e.g., with local LLMs like LM Studio). Original error:",
    "```",
    trimmed || "Unknown error",
    "```",
  ].join("\n");
};

export const resolveEnforceFinalTag = (run: FollowupRun["run"], provider: string) =>
  Boolean(run.enforceFinalTag || isReasoningTagProvider(provider));

export function resolveRunPriorTrace(run: FollowupRun["run"]): ReadonlyArray<TraceStep> | undefined {
  return run.priorTrace && run.priorTrace.length > 0 ? run.priorTrace : undefined;
}

/** The account the walk is told a person named, and the one picked for the chat, which it holds the turn to while that can't run. */
export function resolveRunNamedAccount(run: FollowupRun["run"]): {
  namedProfileId?: string;
  pickedProfileId?: string;
} {
  // An account the user named for this chat (authProfileOverride or `model@<profileId>`) is a choice on purpose.
  const named = run.authProfileId && run.authProfileIdSource === "user" ? run.authProfileId : run.pinnedProfileId;
  return {
    ...(named ? { namedProfileId: named } : {}),
    ...(run.pickedAccountId ? { pickedProfileId: run.pickedAccountId } : {}),
  };
}

/** The run's model can't answer because its provider, or the router its accounts are behind, is switched off. */
export function runProviderIsOff(run: FollowupRun["run"]): boolean {
  return (
    readOperatorDisabledProviderIds().size > 0 &&
    chatProviderOffFailure({
      cfg: run.config,
      store: ensureAuthProfileStore(run.agentDir, { allowKeychainPrompt: false }),
      provider: run.provider,
      model: run.model,
      ...(run.poolId ? { poolId: run.poolId } : {}),
      ...(run.primaryAllowedProfileIds ? { allowedProfileIds: run.primaryAllowedProfileIds } : {}),
      ...(run.pickedAccountId ? { named: run.pickedAccountId } : {}),
    }) !== undefined
  );
}

export function resolveModelFallbackOptions(
  run: FollowupRun["run"],
  /** The run's chosen first model runs as a program here and this turn may not start it (`agents/cli-owner-turn.ts`). */
  opts: { primaryRefusedForTurn?: boolean } = {},
) {
  // Disable failover for passthrough provider tests so only the target
  // provider is tried. Without this, the runtime falls back to configured
  // defaults and reports confusing errors from unrelated providers.
  if (typeof run.sessionKey === "string" && run.sessionKey.startsWith("agent:passthrough:test:")) {
    return {
      cfg: run.config,
      provider: run.provider,
      model: run.model,
      agentDir: run.agentDir,
      fallbacksOverride: [],
    };
  }
  const priorTrace = resolveRunPriorTrace(run);
  const { fallbacks, ...allowed } = resolveRunAccounts(run);
  const nextRecommendedModel = resolveNextRecommendedModel({
    cfg: run.config,
    agentId: run.agentId,
    sessionKey: run.sessionKey,
    provider: run.provider,
    model: run.model,
    ...(run.pickedModel ? { pickedModel: true, pickedByAuto: run.pickedByAuto } : {}),
    ...(run.configuredModel ? { configuredModel: run.configuredModel } : {}),
    ...(run.routedAs ? { routedAs: routedAsNow(run) } : {}),
    ...(run.resolvedPool ? { resolvedPool: run.resolvedPool } : run.poolId ? { poolId: run.poolId } : {}),
  });
  return {
    cfg: run.config,
    provider: run.provider,
    model: run.model,
    ...(run.pickedModel ? { pickedModel: true } : {}),
    ...(run.operatorPickedModel ? { operatorPickedModel: true, chatAccountOf: readChatAccountAt(run) } : {}),
    ...allowed,
    ruleId: ruleOfRun(run),
    ...(run.poolId ? { poolId: run.poolId } : {}),
    agentDir: run.agentDir,
    fallbacksOverride:
      fallbacks ??
      resolveRunModelFallbacksOverride({
        cfg: run.config,
        agentId: run.agentId,
        sessionKey: run.sessionKey,
        provider: run.provider,
        model: run.model,
        ...(allowed.primaryAllowedProfileIds ? { primaryAllowedProfileIds: allowed.primaryAllowedProfileIds } : {}),
        ...(run.pickedByAuto ? { pickedByAuto: run.pickedByAuto } : {}),
        ...(run.routedAs ? { routedAs: routedAsNow(run) } : {}),
        ...(run.resolvedPool ? { resolvedPool: run.resolvedPool } : run.poolId ? { poolId: run.poolId } : {}),
        ...(opts.primaryRefusedForTurn === true ? { primaryRefusedForTurn: true } : {}),
      }),
    ...(nextRecommendedModel ? { nextRecommendedModel } : {}),
    ...(priorTrace ? { priorTrace } : {}),
    ...resolveRunNamedAccount(run),
  };
}

/**
 * The thinking level for one attempt of a queued run. A run that carries
 * `attemptThinking` resolves per model through the one ladder
 * (agents/thinking-resolution.ts), so a fallback candidate runs at its own
 * chain entry's level; a run without it keeps the single level it was given.
 */
export function resolveRunAttemptThinkLevel(
  run: FollowupRun["run"],
  provider: string,
  model: string,
  /** The walk's word that this model stands in for the refused one. */
  standIn = false,
): ThinkLevel | undefined {
  if (!run.attemptThinking) {
    return run.thinkLevel;
  }
  return resolveAttemptThinking({ cfg: run.config, provider, model, ...run.attemptThinking, standIn }).level;
}

export function buildEmbeddedRunBaseParams(params: {
  run: FollowupRun["run"];
  provider: string;
  model: string;
  runId: string;
  authProfile: ReturnType<typeof resolveProviderScopedAuthProfile>;
  allowTransientCooldownProbe?: boolean;
  onModelRefusal?: "leave" | "leave-after-accounts";
  standIn?: true;
  /** The walk went on to this model after another. */
  fallback?: true;
}) {
  return {
    sessionFile: params.run.sessionFile,
    workspaceDir: params.run.workspaceDir,
    agentDir: params.run.agentDir,
    config: params.run.config,
    skillsSnapshot: params.run.skillsSnapshot,
    ownerNumbers: params.run.ownerNumbers,
    clientMessageId: params.run.clientMessageId,
    uiResponse: params.run.uiResponse,
    replyToMessage: params.run.replyToMessage,
    inputProvenance: params.run.inputProvenance,
    senderIsOwner: params.run.senderIsOwner,
    // Beside the boolean, never without it: the refusal the runtime logs names
    // WHICH arm granted owner authority, and this explicit field list is where
    // the value was lost on the `chat.send` ingress -- `authoritySource=absent`
    // on every one of the int-8 probe's chat.send refusals while the agent RPC
    // named `none` (`.local/next-stage/mai-probe-int8.md`, FAIL 1).
    ownerAuthoritySource: params.run.ownerAuthoritySource,
    ...(params.run.primaryOperatorTurn === true ? { primaryOperatorTurn: true } : {}),
    enforceFinalTag: resolveEnforceFinalTag(params.run, params.provider),
    provider: params.provider,
    model: params.model,
    ...params.authProfile,
    ...(params.run.poolId ? { poolId: params.run.poolId } : {}),
    ...(params.run.resolvedPool?.storeUnavailableFenced ? { poolStoreUnavailableFenced: true as const } : {}),
    thinkLevel: resolveRunAttemptThinkLevel(params.run, params.provider, params.model, params.standIn),
    ...fastModeOfAttempt({
      chat: params.run.fastMode,
      turn: params.run,
      provider: params.provider,
      model: params.model,
      fallback: params.fallback === true || params.standIn === true,
    }),
    verboseLevel: params.run.verboseLevel,
    reasoningLevel: params.run.reasoningLevel,
    execOverrides: params.run.execOverrides,
    bashElevated: params.run.bashElevated,
    attended: params.run.attended,
    timeoutMs: params.run.timeoutMs,
    runId: params.runId,
    // A candidate timeout is attempt-level while the model fallback wrapper
    // still owns the run. The resolved run boundary emits the one terminal
    // timeout only when no candidate can continue.
    deferAttemptTimeoutLifecycle: true,
    allowTransientCooldownProbe: params.allowTransientCooldownProbe,
    ...(params.onModelRefusal ? { onModelRefusal: params.onModelRefusal } : {}),
  };
}

export function buildEmbeddedContextFromTemplate(params: {
  run: FollowupRun["run"];
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
}) {
  return {
    sessionId: params.run.sessionId,
    sessionKey: params.run.sessionKey,
    agentId: params.run.agentId,
    messageProvider: resolveOriginMessageProvider({
      originatingChannel: params.sessionCtx.OriginatingChannel,
      provider: params.sessionCtx.Provider,
    }),
    agentAccountId: params.sessionCtx.AccountId,
    messageTo: resolveOriginMessageTo({
      originatingTo: params.sessionCtx.OriginatingTo,
      to: params.sessionCtx.To,
    }),
    messageThreadId: params.sessionCtx.MessageThreadId ?? undefined,
    // Provider threading context for tool auto-injection
    ...buildThreadingToolContext({
      sessionCtx: params.sessionCtx,
      config: params.run.config,
      hasRepliedRef: params.hasRepliedRef,
    }),
  };
}

export function buildTemplateSenderContext(sessionCtx: TemplateContext) {
  return {
    senderId: sessionCtx.SenderId?.trim() || undefined,
    senderName: sessionCtx.SenderName?.trim() || undefined,
    senderUsername: sessionCtx.SenderUsername?.trim() || undefined,
    senderE164: sessionCtx.SenderE164?.trim() || undefined,
  };
}

export function buildEmbeddedRunContexts(params: {
  run: FollowupRun["run"];
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
  provider: string;
}) {
  return {
    authProfile: resolveRunAuthProfile(params.run, params.provider),
    embeddedContext: buildEmbeddedContextFromTemplate({
      run: params.run,
      sessionCtx: params.sessionCtx,
      hasRepliedRef: params.hasRepliedRef,
    }),
    senderContext: buildTemplateSenderContext(params.sessionCtx),
  };
}

export function buildEmbeddedRunExecutionParams(params: {
  run: FollowupRun["run"];
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
  provider: string;
  model: string;
  runId: string;
  allowTransientCooldownProbe?: boolean;
  onModelRefusal?: "leave" | "leave-after-accounts";
  standIn?: true;
  /** The walk went on to this model after another. */
  fallback?: true;
}) {
  const { authProfile, embeddedContext, senderContext } = buildEmbeddedRunContexts(params);
  const runBaseParams = buildEmbeddedRunBaseParams({
    run: params.run,
    provider: params.provider,
    model: params.model,
    runId: params.runId,
    authProfile,
    allowTransientCooldownProbe: params.allowTransientCooldownProbe,
    ...(params.onModelRefusal ? { onModelRefusal: params.onModelRefusal } : {}),
    ...(params.standIn ? { standIn: true as const } : {}),
    ...(params.fallback ? { fallback: true as const } : {}),
  });
  return {
    embeddedContext,
    senderContext,
    runBaseParams,
  };
}
