import crypto from "node:crypto";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
  resolveAgentSkillsFilter,
} from "../../agents/agent-scope.js";
import type { ModelRef } from "../../agents/model-selection.js";
import { waitForProviderList } from "../../agents/providers/discovery-cache.js";
import { sessionRowAccountInput } from "../../agents/routing/chat-context.js";
import { resolveNamedModel, routeAsksMoreThanAccountOffers } from "../../agents/routing/router.js";
import { sessionRowRoutingPoolInput } from "../../agents/routing/session-pool-rule.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { DEFAULT_AGENT_WORKSPACE_DIR, ensureAgentWorkspace } from "../../agents/workspace.js";
import { appMessageIsOutside } from "../../apps/permissions/index.js";
import { resolveChannelModelOverride } from "../../channels/model-overrides.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { announceInboundAccepted, settleInboundAccepted } from "../../gateway/accept-pending.js";
import { logVerbose } from "../../globals.js";
import { defaultRuntime } from "../../runtime.js";
import { readDamagedChat } from "../../sessions/damaged-chat.js";
import { normalizeStringEntries } from "../../shared/string-normalization.js";
import {
  recordOperatorParticipation,
  resolveInboundParticipationChannel,
  shouldRecordInboundChannelParticipation,
} from "../../sidebar/operator-participation.js";
import { resolveCommandAuthorization } from "../command-auth.js";
import type { MsgContext } from "../templating.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { askAutoForChannelTurn } from "./channel-auto.js";
import { resolveConfiguredModelName } from "./configured-model-ref.js";
import { damagedChatReply } from "./damaged-chat-reply.js";
import { resolveDefaultModel } from "./directive-handling.defaults.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { handleInlineActions } from "./get-reply-inline-actions.js";
import { runPreparedReply } from "./get-reply-run.js";
import { harnessCommandAnswer } from "./harness-command-answer.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { importInboundMedia } from "./inbound-media-attachments.js";
import { inboundTurnUseContext, withInboundTurnUseScope } from "./inbound-turn-use.js";
import { transcribeInboundVoiceNotes } from "./inbound-voice-notes.js";
import { emitPreAgentMessageHooks } from "./message-preprocess-hooks.js";
import { initSessionState, resolveSessionStateKey } from "./session.js";
import { stageSandboxMedia } from "./stage-sandbox-media.js";
import { createTypingController } from "./typing.js";

function mergeSkillFilters(channelFilter?: string[], agentFilter?: string[]): string[] | undefined {
  const normalize = (list?: string[]) => {
    if (!Array.isArray(list)) {
      return undefined;
    }
    return normalizeStringEntries(list);
  };
  const channel = normalize(channelFilter);
  const agent = normalize(agentFilter);
  if (!channel && !agent) {
    return undefined;
  }
  if (!channel) {
    return agent;
  }
  if (!agent) {
    return channel;
  }
  if (channel.length === 0 || agent.length === 0) {
    return [];
  }
  const agentSet = new Set(agent);
  return channel.filter((name) => agentSet.has(name));
}

function hasInboundMedia(ctx: MsgContext): boolean {
  return Boolean(
    ctx.StickerMediaIncluded ||
    ctx.Sticker ||
    ctx.MediaPath?.trim() ||
    ctx.MediaUrl?.trim() ||
    ctx.MediaPaths?.some((value) => value?.trim()) ||
    ctx.MediaUrls?.some((value) => value?.trim()) ||
    ctx.MediaTypes?.length,
  );
}

function hasLinkCandidate(ctx: MsgContext): boolean {
  const message = ctx.BodyForCommands ?? ctx.CommandBody ?? ctx.RawBody ?? ctx.Body;
  if (!message) {
    return false;
  }
  return /\bhttps?:\/\/\S+/i.test(message);
}

async function applyMediaUnderstandingIfNeeded(params: {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  agentDir?: string;
  activeModel: { provider: string; model?: string };
  inboundTurn: true;
}): Promise<boolean> {
  if (!hasInboundMedia(params.ctx)) {
    return false;
  }
  // Whether the active model sees pictures is read from the catalogue, which needs its provider's list.
  await waitForProviderList(params.activeModel.provider);
  const { applyMediaUnderstanding } = await import("../../media-understanding/apply.runtime.js");
  await applyMediaUnderstanding(params);
  return true;
}

async function applyLinkUnderstandingIfNeeded(params: { ctx: MsgContext; cfg: PlayerOneConfig }): Promise<boolean> {
  if (!hasLinkCandidate(params.ctx)) {
    return false;
  }
  const { applyLinkUnderstanding } = await import("../../link-understanding/apply.runtime.js");
  await applyLinkUnderstanding(params);
  return true;
}

/**
 * Reply to an inbound message.
 *
 * The session shows as working from the moment the message is accepted, not
 * from the moment its run begins: before the run there may be seconds of
 * preparation (the media understanding pass, the workspace copy of the files,
 * a voice note's transcription) during which the web chat used to show nothing
 * (operator, 2026-10-02). The accept marker every web send already uses
 * (`gateway/accept-pending.ts`) is set here under the run id the run will take,
 * so the run's own start carries the indicator on without a gap, and it is
 * settled when the message is done with, however that happens, so it is never
 * left on. A heartbeat is the agent's own, not a message, and is left out.
 */
export async function getReplyFromConfig(
  ctx: MsgContext,
  opts?: GetReplyOptions,
  configOverride?: PlayerOneConfig,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const cfg = configOverride ?? loadConfig();
  if (opts?.isSentry) {
    return await replyToAcceptedMessage(ctx, opts, cfg);
  }
  const sessionKey = resolveSessionStateKey({ ctx: finalizeInboundContext(ctx), cfg });
  const runId = opts?.runId ?? crypto.randomUUID();
  announceInboundAccepted({ sessionKey, runId });
  try {
    return await replyToAcceptedMessage(ctx, { ...opts, runId }, cfg);
  } finally {
    settleInboundAccepted({ sessionKey, runId });
  }
}

async function replyToAcceptedMessage(
  ctx: MsgContext,
  opts: GetReplyOptions | undefined,
  cfg: PlayerOneConfig,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const isFastTestEnv = process.env.PLAYER_ONE_TEST_FAST === "1";
  const targetSessionKey = ctx.CommandSource === "native" ? ctx.CommandTargetSessionKey?.trim() : undefined;
  const agentSessionKey = targetSessionKey || ctx.SessionKey;
  const agentId = resolveSessionAgentId({
    sessionKey: agentSessionKey,
    config: cfg,
  });
  // Before anything paid or written for the message: its files, its voice notes, its media.
  const stateKey = resolveSessionStateKey({ ctx: finalizeInboundContext(ctx), cfg });
  const damagedChat = readDamagedChat(resolveStorePath(cfg.session?.store, { agentId }), stateKey, {
    mainKey: cfg.session?.mainKey,
  });
  if (damagedChat) {
    const reply = damagedChatReply({
      chat: damagedChat,
      ctx,
      sessionKey: stateKey,
      heartbeat: opts?.isSentry === true,
    });
    return opts?.isSentry ? undefined : reply;
  }
  const mergedSkillFilter = mergeSkillFilters(opts?.skillFilter, resolveAgentSkillsFilter(cfg, agentId));
  const resolvedOpts = mergedSkillFilter !== undefined ? { ...opts, skillFilter: mergedSkillFilter } : opts;
  const agentCfg = cfg.agents?.defaults;
  const sessionCfg = cfg.session;
  let { defaultProvider, defaultModel, aliasIndex, route, routingContext } = resolveDefaultModel({
    cfg,
    agentId,
    sessionKey: agentSessionKey,
    messageChannel: ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider,
    surface: "messaging",
  });
  let provider = defaultProvider;
  // Undefined while nothing names a model (no route, no pin yet): a channel or
  // sentry override or the chat's pin may supply one, and the reply refuses
  // in resolveReplyDirectives when none does.
  let model: string | undefined = defaultModel;
  let hasResolvedSentryModelOverride = false;
  /** The model set for heartbeats or for this channel, as it was written. */
  let configuredRaw = "";
  if (opts?.isSentry) {
    // Prefer the resolved per-agent sentry model passed from the sentry runner,
    // fall back to the global defaults sentry model for backward compatibility.
    const heartbeatRaw = opts.sentryModelOverride?.trim() ?? agentCfg?.sentry?.model?.trim() ?? "";
    const heartbeatRef = heartbeatRaw
      ? resolveConfiguredModelName({ cfg, raw: heartbeatRaw, defaultProvider, aliasIndex })
      : undefined;
    if (heartbeatRef) {
      provider = heartbeatRef.provider;
      model = heartbeatRef.model;
      hasResolvedSentryModelOverride = true;
      configuredRaw = heartbeatRaw;
    }
  }

  const workspaceDirRaw = resolveAgentWorkspaceDir(cfg, agentId) ?? DEFAULT_AGENT_WORKSPACE_DIR;
  const workspace = await ensureAgentWorkspace({
    dir: workspaceDirRaw,
    ensureBootstrapFiles: !agentCfg?.skipBootstrap && !isFastTestEnv,
    agentId,
  });
  const workspaceDir = workspace.dir;
  const agentDir = resolveAgentDir(cfg, agentId);
  const timeoutMs = resolveAgentTimeoutMs({ cfg, overrideSeconds: opts?.timeoutOverrideSeconds });
  const configuredTypingSeconds = agentCfg?.typingIntervalSeconds ?? sessionCfg?.typingIntervalSeconds;
  const typingIntervalSeconds = typeof configuredTypingSeconds === "number" ? configuredTypingSeconds : 6;
  const typing = createTypingController({
    onReplyStart: opts?.onReplyStart,
    onCleanup: opts?.onTypingCleanup,
    typingIntervalSeconds,
    // The run lifecycle is the source of truth. Keep the indicator alive for
    // the full permitted run, then let the runner's finally block stop it.
    typingTtlMs: timeoutMs,
    silentToken: SILENT_REPLY_TOKEN,
    log: defaultRuntime.log,
  });
  opts?.onTypingController?.(typing);

  const finalized = finalizeInboundContext(ctx);
  // Set when only the chat's coding harness may answer this message: no model of Arc's own runs for it, here or below.
  const handToHarness = opts?.onHandToHarness;
  // The same for a command the operator's side sent there: it is answered, or its skill goes to the harness.
  const answersForHarness = opts?.onHandSkillToHarness !== undefined;
  const inHarnessChat = handToHarness !== undefined || answersForHarness;

  if (!isFastTestEnv && !inHarnessChat) {
    // Before the run, so outside its turn scope: the message's own turn judges the accounts that read its media (T-1207).
    await withInboundTurnUseScope({ ctx: finalized, cfg, trigger: opts?.isSentry ? "heartbeat" : "user" }, () =>
      applyMediaUnderstandingIfNeeded({
        ctx: finalized,
        cfg,
        agentDir,
        activeModel: { provider, model },
        inboundTurn: true,
      }),
    );
    await applyLinkUnderstandingIfNeeded({
      ctx: finalized,
      cfg,
    });
  }

  // The message's files go to the chat's workspace, and its voice notes
  // through the web chat's voice-note step, before anything reads the
  // message's text: the transcript is the sender's words for commands, the
  // session and the turn alike, as a web voice note's is. Before sandbox
  // staging too, which rewrites the message's paths.
  const inboundSessionKey = resolveSessionStateKey({ ctx: finalized, cfg });
  const importedMedia = await importInboundMedia({
    ctx: finalized,
    cfg,
    agentId,
    sessionKey: inboundSessionKey,
    workspaceDir,
  });
  const inboundAttachments = inHarnessChat
    ? importedMedia.files
    : await withInboundTurnUseScope(
        { ctx: finalized, cfg, sessionKey: inboundSessionKey, trigger: opts?.isSentry ? "heartbeat" : "user" },
        () =>
          transcribeInboundVoiceNotes({
            ctx: finalized,
            cfg,
            agentId,
            sessionKey: inboundSessionKey,
            imported: importedMedia,
          }),
      );
  emitPreAgentMessageHooks({
    ctx: finalized,
    cfg,
    isFastTestEnv,
  });

  const commandAuthorized = finalized.CommandAuthorized;
  const inboundAuth = resolveCommandAuthorization({
    ctx: finalized,
    cfg,
    commandAuthorized,
  });
  const sessionState = await initSessionState({
    ctx: finalized,
    cfg,
    commandAuthorized,
  });
  const addedToRow = await opts?.onSessionRowSaved?.();
  if (addedToRow) {
    Object.assign(sessionState.sessionEntry, addedToRow);
  }
  let {
    sessionCtx,
    sessionEntry,
    previousSessionEntry,
    sessionStore,
    sessionKey,
    sessionId,
    isNewSession,
    systemSent,
    abortedLastRun,
    storePath,
    sessionScope,
    groupResolution,
    isGroup,
    triggerBodyNormalized,
  } = sessionState;

  const sessionPoolId = sessionEntry.poolId?.trim();
  const rowAccount = sessionRowAccountInput(sessionEntry);
  /** The route so far was read before the chat's row: read again in its pool, and with the account it is on. */
  const readRouteAgain = (account: { chatAccount?: string }) => {
    const turnSessionKey = sessionKey || agentSessionKey;
    return resolveDefaultModel({
      cfg,
      agentId,
      sessionKey: turnSessionKey,
      messageChannel: ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider,
      surface: "messaging",
      // A web chat or channel turn about to pay from this row.
      ...sessionRowRoutingPoolInput(sessionEntry, turnSessionKey ? { sessionKey: turnSessionKey } : undefined),
      ...account,
    });
  };
  if (sessionPoolId && sessionPoolId.toLowerCase() !== route.poolId?.toLowerCase()) {
    ({ defaultProvider, defaultModel, aliasIndex, route, routingContext } = readRouteAgain({}));
  }
  // A pick leaves the account the chat is on, so what counts as going back to the default is the default without it.
  const defaultAfterPick = { provider: defaultProvider, model: defaultModel };
  if (routeAsksMoreThanAccountOffers(route, rowAccount.chatAccount)) {
    ({ defaultProvider, defaultModel, aliasIndex, route, routingContext } = readRouteAgain(rowAccount));
  }
  if (!hasResolvedSentryModelOverride) {
    provider = defaultProvider;
    model = defaultModel;
  }
  routingContext = { ...routingContext, ...rowAccount };

  const channelModelOverride = resolveChannelModelOverride({
    cfg,
    channel:
      groupResolution?.channel ??
      sessionEntry.channel ??
      sessionEntry.origin?.provider ??
      (typeof finalized.OriginatingChannel === "string" ? finalized.OriginatingChannel : undefined) ??
      finalized.Provider,
    groupId: groupResolution?.id ?? sessionEntry.groupId,
    groupChannel: sessionEntry.groupChannel ?? sessionCtx.GroupChannel ?? finalized.GroupChannel,
    groupSubject: sessionEntry.subject ?? sessionCtx.GroupSubject ?? finalized.GroupSubject,
    parentSessionKey: sessionCtx.ParentSessionKey,
  });
  const hasSessionModelOverride = Boolean(sessionEntry.modelOverride?.trim() || sessionEntry.providerOverride?.trim());
  let channelModelApplied = false;
  if (!hasResolvedSentryModelOverride && !hasSessionModelOverride && channelModelOverride) {
    const resolved = resolveConfiguredModelName({ cfg, raw: channelModelOverride.model, defaultProvider, aliasIndex });
    if (resolved) {
      provider = resolved.provider;
      model = resolved.model;
      channelModelApplied = true;
      configuredRaw = channelModelOverride.model;
    }
  }
  // One written as a name such as `opus` starts on its provider's next model when the connection doesn't offer it.
  let configuredName: { means: ModelRef; startsOn: ModelRef } | undefined;
  if (configuredRaw && model) {
    const means = { provider, model };
    const startsOn = resolveNamedModel({
      cfg,
      poolId: route.poolId,
      name: configuredRaw,
      ref: means,
      ...rowAccount,
    })?.ref;
    if (startsOn) {
      configuredName = { means, startsOn };
      ({ provider, model } = startsOn);
    }
  }

  // A chat on a messaging channel asks Auto as a web chat does, once its
  // route is settled and before its pin is read (channel-auto.ts).
  // Auto's ask, the message's commands and inline actions run before the run: its turn, read once the session is
  // settled, judges the accounts they use (T-1207).
  const preRunTurn = inboundTurnUseContext({
    ctx: finalized,
    cfg,
    sessionKey,
    sessionCtx,
    trigger: opts?.isSentry ? "heartbeat" : "user",
  });
  // The same turn for a reply that has no run (a command's, an inline action's): what the dispatch speaks it by. A run
  // that starts later reports its own read over this one.
  opts?.onTurnUseContext?.(preRunTurn);
  if (!inHarnessChat) {
    await runInTurnUseScope(preRunTurn, () =>
      askAutoForChannelTurn({
        cfg,
        agentId,
        agentDir,
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        route,
        routingContext,
        prompt: triggerBodyNormalized,
        arrivedOn: finalized.Provider,
        provenanceKind: finalized.InputProvenance?.kind,
        ...(opts?.abortSignal ? { signal: opts.abortSignal } : {}),
        runNamesModel: hasResolvedSentryModelOverride || channelModelApplied,
        automated: opts?.isSentry === true,
      }),
    );
  }

  const directiveResult = await runInTurnUseScope(preRunTurn, () =>
    resolveReplyDirectives({
      ctx: finalized,
      cfg,
      agentId,
      agentDir,
      workspaceDir,
      agentCfg,
      sessionCtx,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      sessionScope,
      groupResolution,
      isGroup,
      triggerBodyNormalized,
      commandAuthorized,
      defaultProvider,
      defaultModel,
      defaultAfterPick,
      aliasIndex,
      route,
      provider,
      model,
      hasResolvedSentryModelOverride,
      channelModelApplied,
      typing,
      opts: resolvedOpts,
      skillFilter: mergedSkillFilter,
    }),
  );
  const recordEarlyExitParticipation = (auth: { senderIsOwner?: boolean; ownerAuthoritySource?: string }) => {
    if (
      shouldRecordInboundChannelParticipation({
        sessionKey,
        senderIsOwner: auth.senderIsOwner,
        ownerAuthoritySource: auth.ownerAuthoritySource,
        channel: resolveInboundParticipationChannel(finalized, sessionCtx),
        surface: finalized.Surface ?? sessionCtx.Surface,
        provenanceKind: finalized.InputProvenance?.kind ?? sessionCtx.InputProvenance?.kind,
        isSentry: resolvedOpts?.isSentry,
        trustedRunAuthority: finalized.TrustedRunAuthority,
        senderIsApp: appMessageIsOutside(finalized),
        senderIsSoftware: finalized.SenderIsSoftware,
      })
    ) {
      void recordOperatorParticipation({ sessionKey, agentId }).catch((error: unknown) => {
        logVerbose(
          `operator participation index failed for ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  };

  if (directiveResult.kind === "reply") {
    recordEarlyExitParticipation(inboundAuth);
    return directiveResult.reply;
  }

  let {
    commandSource,
    command,
    allowTextCommands,
    skillCommands,
    directives,
    cleanedBody,
    elevatedEnabled,
    elevatedAllowed,
    elevatedFailures,
    defaultActivation,
    resolvedThinkLevel,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    execOverrides,
    blockStreamingEnabled,
    blockReplyChunking,
    resolvedBlockStreamingBreak,
    provider: resolvedProvider,
    model: resolvedModel,
    modelState,
    contextTokens,
    inlineStatusRequested,
    directiveAck,
    perMessageQueueMode,
    perMessageQueueOptions,
  } = directiveResult.result;
  provider = resolvedProvider;
  model = resolvedModel;

  const configuredModel =
    hasResolvedSentryModelOverride || channelModelApplied
      ? // The message may have named another model since.
        configuredName?.startsOn.provider === provider && configuredName.startsOn.model === model
        ? { named: configuredName.means }
        : {}
      : undefined;
  const routedAs = {
    messageChannel: routingContext.messageChannel,
    surface: routingContext.surface,
    projectId: routingContext.projectId,
    chatAccount: routingContext.chatAccount,
  };
  const onPin = modelState.pinned === true && provider === modelState.provider && model === modelState.model;

  const inlineActionResult = await runInTurnUseScope(preRunTurn, () =>
    handleInlineActions({
      modelChoice: {
        ...(onPin ? { pickedModel: true, pickedByAuto: modelState.pinnedByAuto } : {}),
        ...(configuredModel ? { configuredModel } : {}),
        routedAs,
      },
      ...(modelState.waitingPickAlone && provider === modelState.provider && model === modelState.model
        ? { waitingPickAlone: modelState.waitingPickAlone }
        : {}),
      ...(modelState.missingExtensionPin && provider === modelState.provider && model === modelState.model
        ? { missingExtensionPin: modelState.missingExtensionPin }
        : {}),
      ctx,
      sessionCtx,
      cfg,
      agentId,
      agentDir,
      route,
      sessionEntry,
      previousSessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      sessionScope,
      workspaceDir,
      isGroup,
      opts: resolvedOpts,
      typing,
      allowTextCommands,
      inlineStatusRequested,
      command,
      skillCommands,
      directives,
      cleanedBody,
      elevatedEnabled,
      elevatedAllowed,
      elevatedFailures,
      defaultActivation: () => defaultActivation,
      resolvedThinkLevel,
      resolvedVerboseLevel,
      resolvedReasoningLevel,
      resolvedElevatedLevel,
      blockReplyChunking,
      resolvedBlockStreamingBreak,
      resolveDefaultThinkingLevel: modelState.resolveDefaultThinkingLevel,
      provider,
      model,
      contextTokens,
      directiveAck,
      abortedLastRun,
      skillFilter: mergedSkillFilter,
    }),
  );
  if (inlineActionResult.kind === "reply") {
    recordEarlyExitParticipation(command);
    return inlineActionResult.reply;
  }
  directives = inlineActionResult.directives;
  abortedLastRun = inlineActionResult.abortedLastRun ?? abortedLastRun;

  if (handToHarness) {
    typing.cleanup();
    handToHarness();
    return undefined;
  }
  if (answersForHarness) {
    typing.cleanup();
    recordEarlyExitParticipation(command);
    return { text: harnessCommandAnswer(sessionEntry?.acp?.agent, command.commandBodyNormalized) };
  }

  await stageSandboxMedia({
    ctx,
    sessionCtx,
    cfg,
    sessionKey,
    workspaceDir,
  });

  return runPreparedReply({
    ...(configuredModel ? { configuredModel } : {}),
    routedAs,
    ctx,
    sessionCtx,
    cfg,
    agentId,
    agentDir,
    agentCfg,
    sessionCfg,
    commandAuthorized,
    command,
    commandSource,
    allowTextCommands,
    directives,
    defaultActivation,
    resolvedThinkLevel,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    execOverrides,
    elevatedEnabled,
    elevatedAllowed,
    blockStreamingEnabled,
    blockReplyChunking,
    resolvedBlockStreamingBreak,
    modelState,
    provider,
    model,
    perMessageQueueMode,
    perMessageQueueOptions,
    typing,
    opts: resolvedOpts,
    // The run's own model stands in for the label when the route names none.
    defaultModel: defaultModel ?? model,
    timeoutMs,
    isNewSession,
    systemSent,
    sessionEntry,
    sessionStore,
    sessionKey,
    sessionId,
    storePath,
    workspaceDir,
    abortedLastRun,
    inboundAttachments,
  });
}
