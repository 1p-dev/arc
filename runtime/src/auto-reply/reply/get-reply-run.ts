import crypto from "node:crypto";
import type { ConfiguredRunModel, RunModelChoice } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { withoutAgentNamedAccount } from "../../agents/auth-profiles/drop-agent-named-account.js";
import {
  isCredentialExtensionNotConfirmedInstalled,
  mayCredentialExtensionServe,
} from "../../agents/auth-profiles/extension-ready.js";
import { resolvePinnedTurnAllowedProfiles } from "../../agents/auth-profiles/payer-affinity.js";
import { pickedAccountOffAlone } from "../../agents/auth-profiles/picked-account-hold.js";
import { sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { noteTurnMessage } from "../../agents/bash-tools.exec-wake-other-input.js";
import type { ExecToolDefaults } from "../../agents/bash-tools.js";
import { buildAgentRequestTimeContext } from "../../agents/current-time.js";
import { resolveOwnerExecElevation } from "../../agents/exec-elevation-owner.js";
import { chatFastModeOfTurn } from "../../agents/fast-mode.js";
import { operatorTimeZoneForTurn } from "../../agents/prompt/operator-section.js";
import {
  resolveActivePoolForContext,
  resolvedPoolOfRoute,
  sessionRowPoolInput,
  type ResolvedPoolRef,
} from "../../agents/routing/active-pool.js";
import {
  isNamedAccountPinSource,
  isProfileIdForProvider,
  namedUserAccountPinOf,
  removedDirectAccountRecordIfSingleStore,
} from "../../agents/routing/removed-account-refusal.js";
import { checkReplyPipelineUserPromptAnswer } from "../../agents/tools/user-prompt-answer-check.js";
import { appMessageIsOutside } from "../../apps/permissions/index.js";
import { routeDroppedTraceSteps, shouldAnnounceDisplacement } from "../../canon/displacement.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../../config/sessions/paths.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { logVerbose } from "../../globals.js";
import { resolveSystemEventOriginClass } from "../../infra/system-event-origin.js";
import { extractMediaUserText } from "../../media-understanding/format.js";
import { clearCommandLane, getQueueSize } from "../../process/command-queue.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import type { ChatAttachmentManifestRef } from "../../sessions/chat-attachment-manifest-codec.js";
import { sessionSettingsSlot } from "../../sessions/settings-change.js";
import type { InboundSystemEntry } from "../../sessions/system-entry.js";
import {
  recordOperatorParticipation,
  resolveInboundParticipationChannel,
  shouldRecordInboundChannelParticipation,
} from "../../sidebar/operator-participation.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import { isNonUserReplyTurn } from "../command-auth.js";
import { hasControlCommand } from "../command-detection.js";
import { resolveEnvelopeFormatOptions } from "../envelope.js";
import {
  buildInboundMediaSystemEntry,
  INBOUND_MEDIA_WITHOUT_CAPTION_BODY,
  type InboundMediaWorkspaceFile,
} from "../media-note.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import {
  type ElevatedLevel,
  normalizeThinkLevel,
  type ReasoningLevel,
  reconcileThinkLevel,
  supportsXHighThinking,
  type ThinkLevel,
  type VerboseLevel,
} from "../thinking.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { applySessionHints } from "./body.js";
import { buildUnauthorizedCommandRefusal } from "./commands-refusal.js";
import type { buildCommandContext } from "./commands.js";
import type { InlineDirectives } from "./directive-handling.js";
import { buildGroupChatContext, buildGroupIntro } from "./groups.js";
import { buildInboundMetaSystemPrompt, buildInboundUserContextPrefix } from "./inbound-meta.js";
import { messageOriginFacts } from "./inbound-turn-use.js";
import type { createModelSelectionState } from "./model-selection.js";
import { resolveQueueSettings } from "./queue/settings.js";
import { drainSystemEventsEntry } from "./session-system-events.js";
import { resolveTypingMode } from "./typing-mode.js";
import { resolveRunTypingPolicy } from "./typing-policy.js";
import type { TypingController } from "./typing.js";
import { appendUntrustedContext } from "./untrusted-context.js";

type AgentDefaults = NonNullable<PlayerOneConfig["agents"]>["defaults"];
type ExecOverrides = Pick<ExecToolDefaults, "host" | "security" | "ask" | "node">;

let piEmbeddedRuntimePromise: Promise<typeof import("../../agents/pi-embedded.runtime.js")> | null = null;
let agentRunnerRuntimePromise: Promise<typeof import("./agent-runner.runtime.js")> | null = null;
let sessionUpdatesRuntimePromise: Promise<typeof import("./session-updates.runtime.js")> | null = null;

function loadPiEmbeddedRuntime() {
  piEmbeddedRuntimePromise ??= import("../../agents/pi-embedded.runtime.js");
  return piEmbeddedRuntimePromise;
}

function loadAgentRunnerRuntime() {
  agentRunnerRuntimePromise ??= import("./agent-runner.runtime.js");
  return agentRunnerRuntimePromise;
}

function loadSessionUpdatesRuntime() {
  sessionUpdatesRuntimePromise ??= import("./session-updates.runtime.js");
  return sessionUpdatesRuntimePromise;
}

type RunPreparedReplyParams = {
  /** The reply's model is the one the operator set for this channel or for heartbeats, unless the message names another. */
  configuredModel?: ConfiguredRunModel;
  /** The channel and surface the message's route was read for. */
  routedAs?: RunModelChoice["routedAs"];
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  cfg: PlayerOneConfig;
  agentId: string;
  agentDir: string;
  agentCfg: AgentDefaults;
  sessionCfg: PlayerOneConfig["session"];
  commandAuthorized: boolean;
  command: ReturnType<typeof buildCommandContext>;
  commandSource?: string;
  allowTextCommands: boolean;
  directives: InlineDirectives;
  defaultActivation: Parameters<typeof buildGroupIntro>[0]["defaultActivation"];
  resolvedThinkLevel: ThinkLevel | undefined;
  resolvedVerboseLevel: VerboseLevel | undefined;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel: ElevatedLevel;
  execOverrides?: ExecOverrides;
  elevatedEnabled: boolean;
  elevatedAllowed: boolean;
  blockStreamingEnabled: boolean;
  blockReplyChunking?: {
    minChars: number;
    maxChars: number;
    breakPreference: "paragraph" | "newline" | "sentence";
    flushOnParagraph?: boolean;
  };
  resolvedBlockStreamingBreak: "text_end" | "message_end";
  modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  provider: string;
  model: string;
  perMessageQueueMode?: InlineDirectives["queueMode"];
  perMessageQueueOptions?: {
    debounceMs?: number;
    cap?: number;
    dropPolicy?: InlineDirectives["dropPolicy"];
  };
  typing: TypingController;
  opts?: GetReplyOptions;
  defaultModel: string;
  timeoutMs: number;
  isNewSession: boolean;
  systemSent: boolean;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey: string;
  sessionId?: string;
  storePath?: string;
  workspaceDir: string;
  abortedLastRun: boolean;
  /**
   * The message's files as the agent workspace holds them
   * (`importInboundMediaAttachments`). They ride the message as its
   * `<chat-attachments>` manifest: what the web chat draws in the sender's
   * bubble, and the same reference a web upload gives the agent.
   */
  inboundAttachments?: readonly InboundMediaWorkspaceFile<ChatAttachmentManifestRef>[];
};

export async function runPreparedReply(
  params: RunPreparedReplyParams,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const {
    ctx,
    sessionCtx,
    cfg,
    agentId,
    agentDir,
    agentCfg,
    sessionCfg,
    commandAuthorized,
    command,
    allowTextCommands,
    directives,
    defaultActivation,
    blockStreamingEnabled,
    blockReplyChunking,
    resolvedBlockStreamingBreak,
    modelState,
    provider,
    model,
    perMessageQueueMode,
    perMessageQueueOptions,
    typing,
    opts,
    defaultModel,
    timeoutMs,
    isNewSession,
    systemSent,
    sessionKey,
    sessionId,
    storePath,
    workspaceDir,
    sessionStore,
  } = params;
  const inboundFiles = params.inboundAttachments ?? [];
  const inboundAttachments: ChatAttachmentManifestRef[] = inboundFiles.map((file) => file.ref);
  let {
    sessionEntry,
    resolvedThinkLevel,
    resolvedVerboseLevel,
    resolvedReasoningLevel,
    resolvedElevatedLevel,
    execOverrides,
    abortedLastRun,
  } = params;
  let currentSystemSent = systemSent;

  const isFirstTurnInSession = isNewSession || !currentSystemSent;
  const isGroupChat = sessionCtx.ChatType === "group";
  const wasMentioned = ctx.WasMentioned === true;
  const isSentry = opts?.isSentry === true;
  const { typingPolicy, suppressTyping } = resolveRunTypingPolicy({
    requestedPolicy: opts?.typingPolicy,
    suppressTyping: opts?.suppressTyping === true,
    isSentry,
    originatingChannel: ctx.OriginatingChannel,
  });
  const typingMode = resolveTypingMode({
    configured: sessionCfg?.typingMode ?? agentCfg?.typingMode,
    isGroupChat,
    wasMentioned,
    isSentry,
    typingPolicy,
    suppressTyping,
  });
  const shouldInjectGroupIntro = Boolean(
    isGroupChat && (isFirstTurnInSession || sessionEntry?.groupActivationNeedsSystemIntro),
  );
  // Always include persistent group chat context (name, participants, reply guidance)
  const groupChatContext = isGroupChat ? buildGroupChatContext({ sessionCtx }) : "";
  // Behavioral intro (activation mode, lurking, etc.) only on first turn / activation needed
  const groupIntro = shouldInjectGroupIntro
    ? buildGroupIntro({
        cfg,
        sessionCtx,
        sessionEntry,
        defaultActivation,
        silentToken: SILENT_REPLY_TOKEN,
      })
    : "";
  const groupSystemPrompt = sessionCtx.GroupSystemPrompt?.trim() ?? "";
  const inboundMetaPrompt = buildInboundMetaSystemPrompt(
    isNewSession ? sessionCtx : { ...sessionCtx, ThreadStarterBody: undefined },
  );
  const extraSystemPromptParts = [inboundMetaPrompt, groupChatContext, groupIntro, groupSystemPrompt].filter(Boolean);
  const storedBody = sessionCtx.BodyStripped ?? sessionCtx.Body ?? "";
  // A file the message carries in its manifest needs no channel placeholder
  // (`<media:document>`) standing in for it among the sender's words; the
  // placeholder is read as the media understanding pass reads it.
  const baseBody = inboundAttachments.length > 0 ? (extractMediaUserText(storedBody) ?? "") : storedBody;
  // Use CommandBody/RawBody for command detection (clean message without structural context).
  const rawBodyTrimmed = (ctx.CommandBody ?? ctx.RawBody ?? ctx.Body ?? "").trim();
  const baseBodyTrimmedRaw = baseBody.trim();
  const isWholeMessageCommand = command.commandBodyNormalized.trim() === rawBodyTrimmed;
  if (
    allowTextCommands &&
    (!commandAuthorized || !command.isAuthorizedSender) &&
    isWholeMessageCommand &&
    hasControlCommand(rawBodyTrimmed, cfg)
  ) {
    typing.cleanup();
    // A shared room stays silent -- see commands-refusal.ts for why the
    // platform's own internal channel does not. The caller there was told its
    // turn started, so an unanswered refusal is indistinguishable from a hang
    // (int-7 abnormality 4: a non-owner's `/model` over chat.send answered
    // `{"status":"started"}` and then nothing at all).
    if (!isInternalMessageChannel(ctx.Provider)) {
      logVerbose(`Ignoring unauthorized command from sender: ${command.senderId || "<unknown>"}`);
      return undefined;
    }
    return {
      text: buildUnauthorizedCommandRefusal(command.commandBodyNormalized || rawBodyTrimmed),
    };
  }
  const envelopeOptions = resolveEnvelopeFormatOptions(cfg, { agentId, sessionKey });
  const inboundUserContext = buildInboundUserContextPrefix(
    isNewSession
      ? {
          ...sessionCtx,
          ...(sessionCtx.ThreadHistoryBody?.trim() ? { InboundHistory: undefined, ThreadStarterBody: undefined } : {}),
        }
      : { ...sessionCtx, ThreadStarterBody: undefined },
    envelopeOptions,
  );
  // The inbound "untrusted metadata" (sender / conversation info) is delivered
  // to the model as a HIDDEN entry at run start (see inboundSystemContext on the
  // followup run), NOT woven into the visible turn -- otherwise it renders as
  // untrusted-metadata cards in the transcript. Keep the prompt body clean; the
  // metadata still reaches the model this turn and on replay.
  const baseBodyForPrompt = baseBody;
  const baseBodyTrimmed = baseBodyForPrompt.trim();
  const hasMediaAttachment = Boolean(
    sessionCtx.MediaPath || (sessionCtx.MediaPaths && sessionCtx.MediaPaths.length > 0),
  );
  // Files the channel could not bring in: the sender still sent media, and the
  // message's `inbound-media` entry says what did not arrive.
  const hasMediaNotReceived = (ctx.MediaNotReceived?.length ?? 0) > 0;
  // Gate on real content. The metadata used to inflate the body, so a
  // metadata-only inbound (e.g. a bare forward/reaction) still ran -- preserve
  // that by treating inbound metadata as content for the run/skip decision.
  const hasInboundMeta = inboundUserContext.trim().length > 0;
  if (!baseBodyTrimmed && !hasMediaAttachment && !hasMediaNotReceived && !hasInboundMeta) {
    await typing.onReplyStart();
    logVerbose("Inbound body empty after normalization; skipping agent run");
    typing.cleanup();
    return {
      text: "I didn't receive any text in your message. Please resend or add a caption.",
    };
  }
  // When the user sends media (or only metadata) without text, provide a minimal
  // body so the agent run proceeds and the image/document is injected by the
  // embedded runner. Files that reached the workspace need no stand-in: their
  // manifest is the message, exactly as for a web upload sent without words,
  // and a stand-in would show in the sender's bubble as if they had typed it.
  const effectiveBaseBody = baseBodyTrimmed
    ? baseBodyForPrompt
    : hasMediaAttachment
      ? inboundAttachments.length > 0
        ? ""
        : INBOUND_MEDIA_WITHOUT_CAPTION_BODY
      : hasMediaNotReceived
        ? INBOUND_MEDIA_WITHOUT_CAPTION_BODY
        : "[No text in message]";
  let prefixedBodyBase = await applySessionHints({
    baseBody: effectiveBaseBody,
    abortedLastRun,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    abortKey: command.abortKey,
  });
  const isGroupSession = sessionEntry?.chatType === "group" || sessionEntry?.chatType === "channel";
  const isMainSession = !isGroupSession && sessionKey === normalizeMainKey(sessionCfg?.mainKey);
  // A level typed on THIS turn -- a `/think` directive or the leading
  // low|medium|high token below -- as opposed to the chat's stored level. The
  // two fill different rungs of the ladder (agents/thinking-resolution.ts):
  // the typed one is a live instruction and travels to whichever candidate
  // answers, the stored one belongs to the model the chat selected.
  let turnThinkLevel: ThinkLevel | undefined = directives.hasThinkDirective ? directives.thinkLevel : undefined;
  // Extract first-token think hint from the user body (external_user turns only).
  if (
    !resolvedThinkLevel &&
    prefixedBodyBase &&
    allowTextCommands &&
    !isNonUserReplyTurn(ctx, opts) &&
    ctx.UiResponse === undefined
  ) {
    const parts = prefixedBodyBase.split(/\s+/);
    const maybeLevel = normalizeThinkLevel(parts[0]);
    if (maybeLevel && (maybeLevel !== "xhigh" || supportsXHighThinking(provider, model))) {
      resolvedThinkLevel = maybeLevel;
      turnThinkLevel = maybeLevel;
      prefixedBodyBase = parts.slice(1).join(" ").trim();
    }
  }
  // Drain system events once. They are the runtime's, never the sender's, so
  // they travel as a typed entry written just before the turn (below), not
  // inside the message: prefixed to it, the transcript stored them as the
  // sender's words. The queue/steer path uses effectiveBaseBody (unstripped,
  // no session hints); the immediate-run path uses prefixedBodyBase
  // (post-hints, post-think-hint-strip) so the run sees the cleaned-up body.
  const turnOriginClass = resolveSystemEventOriginClass(messageOriginFacts(ctx, sessionCtx).inputProvenance?.origin);
  const systemEventsEntry = await drainSystemEventsEntry({
    cfg,
    sessionKey,
    isMainSession,
    isNewSession,
    runAuthority: ctx.TrustedRunAuthority,
    originClass: turnOriginClass,
    ...(ctx.SystemEventDrainFilter === "session-settings-only"
      ? { where: (event) => sessionSettingsSlot(event.contextKey) !== undefined }
      : {}),
  });
  prefixedBodyBase = appendUntrustedContext(prefixedBodyBase, sessionCtx.UntrustedContext);
  const threadStarterBody = ctx.ThreadStarterBody?.trim();
  const threadHistoryBody = ctx.ThreadHistoryBody?.trim();
  const threadContextNote = threadHistoryBody
    ? `[Thread history - for context]\n${threadHistoryBody}`
    : threadStarterBody
      ? `[Thread starter - for context]\n${threadStarterBody}`
      : undefined;
  const skillResult =
    process.env.PLAYER_ONE_TEST_FAST === "1"
      ? {
          sessionEntry,
          skillsSnapshot: sessionEntry?.skillsSnapshot,
          systemSent: currentSystemSent,
        }
      : await (async () => {
          const { ensureSkillSnapshot } = await loadSessionUpdatesRuntime();
          return ensureSkillSnapshot({
            sessionEntry,
            sessionStore,
            sessionKey,
            storePath,
            sessionId,
            isFirstTurnInSession,
            workspaceDir,
            cfg,
            skillFilter: opts?.skillFilter,
          });
        })();
  sessionEntry = skillResult.sessionEntry ?? sessionEntry;
  currentSystemSent = skillResult.systemSent;
  const skillsSnapshot = skillResult.skillsSnapshot;
  const prefixedBody = [threadContextNote, prefixedBodyBase].filter(Boolean).join("\n\n");
  // The runtime's note about the files is model-only context, so it travels as
  // a typed entry written just before the turn, never inside the sender's
  // message (`media-note.ts`). The message keeps what was sent: the caption,
  // and the files as its manifest.
  const inboundMediaEntry = buildInboundMediaSystemEntry(ctx, inboundFiles);
  // The queued system events first, then this message's own entry: both are
  // model-only, each its own typed entry, written before the turn.
  // A user_prompt answer it cannot verify gets a note, last, warn-only (private-repo/1p/plans/ui-cards/, DECISIONS 37).
  const userPromptNote = checkReplyPipelineUserPromptAnswer({
    text: baseBodyTrimmedRaw,
    ctx,
    sessionCtx,
    ownerAuthoritySource: command.ownerAuthoritySource,
    transcriptPath: () =>
      sessionId
        ? resolveSessionFilePath(sessionId, sessionEntry, resolveSessionFilePathOptions({ agentId, storePath }))
        : undefined,
    sessionKey,
  });
  const inboundEntryList = [systemEventsEntry, inboundMediaEntry, userPromptNote].filter(
    (entry): entry is InboundSystemEntry => Boolean(entry),
  );
  const inboundSystemEntries = inboundEntryList.length > 0 ? inboundEntryList : undefined;
  const prefixedCommandBody = appendAttachmentManifestToText(prefixedBody, inboundAttachments);
  // Each attempt below resolves its own level from these inputs and the chain
  // entry for the model it tries. The chat's stored level is the `session`
  // rung; it is not handed to a fallback candidate (see `requestedModel`).
  // A default filled in for the asked model is no level of the chat's: a model
  // that stands in for that one would run at it instead of its own.
  const chatHasLevel = sessionEntry?.thinkingLevel !== undefined && !modelState.standsInForPick;
  const storedThinkLevel = turnThinkLevel || !chatHasLevel ? undefined : resolvedThinkLevel;
  if (!resolvedThinkLevel) {
    resolvedThinkLevel = await modelState.resolveDefaultThinkingLevel();
  }
  const reconciledThink = resolvedThinkLevel
    ? reconcileThinkLevel({ level: resolvedThinkLevel, provider, model })
    : undefined;
  if (resolvedThinkLevel && reconciledThink?.changed) {
    const explicitThink = directives.hasThinkDirective && directives.thinkLevel !== undefined;
    if (explicitThink) {
      typing.cleanup();
      return {
        text: `Thinking level "${resolvedThinkLevel}" is not supported for this model. Available: ${reconciledThink.allowed.join(", ")}.`,
      };
    }
    const previousLevel = resolvedThinkLevel;
    resolvedThinkLevel = reconciledThink.level;
    if (sessionEntry && sessionStore && sessionKey && sessionEntry.thinkingLevel === previousLevel) {
      sessionEntry.thinkingLevel = reconciledThink.level;
      sessionEntry.updatedAt = Date.now();
      sessionStore[sessionKey] = sessionEntry;
      if (storePath) {
        await upsertSessionStoreEntry({
          storePath,
          sessionKey,
          entry: sessionEntry,
          preserveLoadState: true,
        });
      }
    }
  }
  const sessionIdFinal = sessionId ?? crypto.randomUUID();
  const sessionFile = resolveSessionFilePath(
    sessionIdFinal,
    sessionEntry,
    resolveSessionFilePathOptions({ agentId, storePath }),
  );
  // No session hints or untrusted context on the deferred body; the drained
  // system events ride `inboundSystemEntries`, which deferred turns carry too.
  const queueBodyBase = [threadContextNote, effectiveBaseBody].filter(Boolean).join("\n\n");
  const queuedBody = appendAttachmentManifestToText(queueBodyBase, inboundAttachments);
  const resolvedQueue = resolveQueueSettings({
    cfg,
    channel: sessionCtx.Provider,
    sessionEntry,
    inlineMode: perMessageQueueMode,
    inlineOptions: perMessageQueueOptions,
  });
  // A mid-turn steer injects TEXT only, so a message carrying an image/document
  // would lose the attachment. Keep media messages on the full-run path: fall
  // back to collect (deferred followup) so the runner injects + persists them.
  if (hasMediaAttachment && (resolvedQueue.mode === "steer" || resolvedQueue.mode === "steer-backlog")) {
    resolvedQueue.mode = "collect";
  }
  const { abortEmbeddedPiRun, isEmbeddedPiRunActive, isEmbeddedPiRunStreaming, resolveEmbeddedSessionLane } =
    await loadPiEmbeddedRuntime();
  const sessionLaneKey = resolveEmbeddedSessionLane(sessionKey ?? sessionIdFinal);
  const laneSize = getQueueSize(sessionLaneKey);
  if (resolvedQueue.mode === "interrupt" && laneSize > 0) {
    const cleared = clearCommandLane(sessionLaneKey);
    const aborted = abortEmbeddedPiRun(sessionIdFinal);
    logVerbose(`Interrupting ${sessionLaneKey} (cleared ${cleared}, aborted=${aborted})`);
  }
  const queueKey = sessionKey ?? sessionIdFinal;
  const isActive = isEmbeddedPiRunActive(sessionIdFinal);
  const isStreaming = isEmbeddedPiRunStreaming(sessionIdFinal);
  const shouldSteer = resolvedQueue.mode === "steer" || resolvedQueue.mode === "steer-backlog";
  const shouldFollowup =
    resolvedQueue.mode === "followup" || resolvedQueue.mode === "collect" || resolvedQueue.mode === "steer-backlog";
  const turnPoolState: { poolId?: string; resolvedPool?: ResolvedPoolRef } = modelState.route
    ? { poolId: modelState.route.poolId, resolvedPool: resolvedPoolOfRoute(modelState.route) }
    : (() => {
        const projectId = sessionKey ? readSessionProjectId(sessionKey) : undefined;
        const resolved = resolveActivePoolForContext({
          // The reply's turn about to pay from this row.
          ...sessionRowPoolInput(sessionEntry, sessionKey ? { sessionKey } : undefined),
          agentId,
          ...(projectId ? { projectId } : {}),
        });
        return {
          poolId: resolved.source === "default" && !resolved.pool ? undefined : resolved.poolId,
          resolvedPool: {
            poolId: resolved.poolId,
            source: resolved.source,
            ...(resolved.storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
          },
        };
      })();
  const effectiveTurnPoolId = turnPoolState.poolId;
  const effectiveResolvedPool = turnPoolState.resolvedPool;
  // The chat's own pick rotates through every account that serves it before another model (T-15b94974f8f3).
  const pickedModel = modelState.pinned === true && provider === modelState.provider && model === modelState.model;
  const pickedByAuto = pickedModel ? modelState.pinnedByAuto : undefined;
  // Only the operator's own pick may use a router connection (`isOperatorModelPin`): never Auto's or an agent's pin.
  const operatorPickedModel = pickedModel && modelState.operatorPinned === true;
  const inheritedPickedModel = pickedModel && modelState.inheritedPickedModel === true;
  const activePinnedProfileId =
    modelState.pinnedProfileId && provider === modelState.provider && model === modelState.model
      ? modelState.pinnedProfileId
      : undefined;
  const sessionPinProfileId = pickedModel ? activePinnedProfileId : undefined;
  const pinAuthStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  const removedDirectPinProfileId = !directives.hasModelDirective ? modelState.removedDirectPin?.profileId : undefined;
  const hasRemovedDirectModelPin = Boolean(
    removedDirectPinProfileId ||
    (sessionPinProfileId &&
      !pinAuthStore.profiles[sessionPinProfileId] &&
      isProfileIdForProvider(sessionPinProfileId, provider) &&
      removedDirectAccountRecordIfSingleStore(sessionPinProfileId, (id) => Boolean(pinAuthStore.profiles[id]))),
  );
  const missingExtPinProfileId = !directives.hasModelDirective ? modelState.missingExtensionPin?.profileId : undefined;
  const hasMissingExtensionModelPin = Boolean(
    !hasRemovedDirectModelPin &&
    (missingExtPinProfileId ||
      (sessionPinProfileId &&
        pinAuthStore.profiles[sessionPinProfileId] &&
        isProfileIdForProvider(sessionPinProfileId, provider) &&
        !mayCredentialExtensionServe(pinAuthStore.profiles[sessionPinProfileId]))),
  );
  const waitingPickAlone =
    provider === modelState.provider && model === modelState.model ? modelState.waitingPickAlone : undefined;
  const effectiveRemovedPinProfileId = removedDirectPinProfileId ?? sessionPinProfileId;
  const effectiveMissingExtPinProfileId = missingExtPinProfileId ?? sessionPinProfileId;
  const authProfileId = hasRemovedDirectModelPin
    ? effectiveRemovedPinProfileId
    : hasMissingExtensionModelPin
      ? effectiveMissingExtPinProfileId
      : (waitingPickAlone ??
        (await resolveSessionAuthProfileOverride({
          cfg,
          provider,
          modelId: model,
          agentDir,
          sessionEntry,
          sessionStore,
          sessionKey,
          storePath,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
          ...(effectiveResolvedPool?.storeUnavailableFenced ? { poolStoreUnavailableFenced: true } : {}),
          ...(isSentry ? { preserveStoredOverride: true } : {}),
          ...(activePinnedProfileId && !modelState.pinned ? { routeProfileId: activePinnedProfileId } : {}),
          ...(pickedModel && modelState.parentModelAccountId
            ? { parentModelAccountId: modelState.parentModelAccountId }
            : {}),
          // Only a turn that starts now may move a cold session (part 6): never a steer or follow-up into an active run,
          // or behind a turn that waits between two tries.
          ...(isEmbeddedPiRunActive(sessionIdFinal, { orWaiting: true }) ? {} : { coldMove: { agentId } }),
        })));
  const rawAuthProfileIdSource =
    authProfileId && authProfileId === sessionEntry?.authProfileOverride
      ? sessionEntry.authProfileOverrideSource
      : undefined;
  const hasRemovedDirectUserPin = Boolean(
    !hasRemovedDirectModelPin &&
    authProfileId &&
    sessionEntry &&
    authProfileId === sessionEntry.authProfileOverride &&
    isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
    !pinAuthStore.profiles[authProfileId] &&
    isProfileIdForProvider(authProfileId, provider) &&
    removedDirectAccountRecordIfSingleStore(authProfileId, (id) => Boolean(pinAuthStore.profiles[id])),
  );
  const hasMissingExtensionUserPin = Boolean(
    !hasRemovedDirectModelPin &&
    !hasRemovedDirectUserPin &&
    !hasMissingExtensionModelPin &&
    authProfileId &&
    sessionEntry &&
    authProfileId === sessionEntry.authProfileOverride &&
    isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
    pinAuthStore.profiles[authProfileId] &&
    isProfileIdForProvider(authProfileId, provider) &&
    isCredentialExtensionNotConfirmedInstalled(pinAuthStore.profiles[authProfileId]),
  );
  const hasOffUserPin = Boolean(
    authProfileId &&
    (authProfileId === waitingPickAlone ||
      (sessionEntry &&
        pickedAccountOffAlone(sessionEntry, pinAuthStore, {
          cfg,
          provider,
          modelId: model,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        }) === authProfileId)),
  );
  const authProfileIdSource =
    hasRemovedDirectModelPin ||
    hasRemovedDirectUserPin ||
    hasMissingExtensionModelPin ||
    hasMissingExtensionUserPin ||
    hasOffUserPin
      ? "user"
      : rawAuthProfileIdSource;
  // The chat's own account comes before one a default or a rule names, also where no other account may take over.
  const heldTo = modelState.pinned
    ? activePinnedProfileId
    : activePinnedProfileId && (authProfileId ?? activePinnedProfileId);
  const primaryAllowedProfileIds = heldTo
    ? resolvePinnedTurnAllowedProfiles({
        store: pinAuthStore,
        profileId: heldTo,
        provider,
        modelId: model,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
      })
    : undefined;
  // Read again as the run starts (`pickedProfileId` of the walk): a thread's row doesn't hold its parent's pick.
  // A model the message names, or one set for the channel or for heartbeats, isn't held to a pick it doesn't run on.
  const ownPick = namedUserAccountPinOf(
    sessionEntry &&
      withoutAgentNamedAccount(sessionEntry, () => pinAuthStore, {
        cfg,
        modelId: model,
        poolId: effectiveTurnPoolId,
      }),
  );
  const runsOnOwnPick =
    pickedModel || authProfileId === ownPick || (!directives.hasModelDirective && !params.configuredModel);
  const pickedAccountId = [
    runsOnOwnPick ? ownPick : undefined,
    pickedModel ? modelState.parentPickedAccountId : undefined,
  ].find((id) => id !== undefined && isProfileIdForProvider(id, provider));
  const enqueuedAt = Date.now();
  const requestSystemContext = [
    // In the operator's zone, except for a sandboxed agent or a chat another
    // instance started, which keep UTC (`operatorTimeZoneForTurn`).
    buildAgentRequestTimeContext(enqueuedAt, operatorTimeZoneForTurn({ agentId, sessionKey })),
    inboundUserContext || undefined,
    // The sending page's context for this message (`chat.send` `extraSystemPrompt`, T-9d2b4e6a1f37): here, not in
    // the system prompt, so a message steered into a running turn carries it too.
    sessionCtx.RequestSystemPrompt?.trim() || undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  const priorTrace = routeDroppedTraceSteps(modelState.route?.dropped);
  // Nobody named this turn's model: it is what answers for the route's first entry.
  const startsOnStandIn =
    !pickedModel &&
    !params.configuredModel &&
    modelState.route?.primaryStandsInFor !== undefined &&
    modelState.route.primary.provider === provider &&
    modelState.route.primary.model === model;
  // The route passed over its first entry for a reason that is not the operator's own choice.
  const routeFellBack =
    !pickedModel &&
    !params.configuredModel &&
    modelState.route?.dropped?.some(
      (entry) => entry.wasPrimary && shouldAnnounceDisplacement({ reason: entry.reason, selection: "default" }),
    ) === true;
  const followupRun = {
    prompt: queuedBody,
    // Compact time plus optional inbound metadata, injected as a hidden entry
    // immediately before the clean turn. It is a new suffix, never base prompt.
    inboundSystemContext: requestSystemContext,
    ...(inboundSystemEntries ? { inboundSystemEntries } : {}),
    ...(sessionCtx.InboundAttachmentPaths?.length ? { inboundAttachmentPaths: sessionCtx.InboundAttachmentPaths } : {}),
    messageId: sessionCtx.MessageSidFull ?? sessionCtx.MessageSid,
    summaryLine: baseBodyTrimmedRaw,
    enqueuedAt,
    // Originating channel for reply routing.
    originatingChannel: ctx.OriginatingChannel,
    originatingTo: ctx.OriginatingTo,
    originatingAccountId: ctx.AccountId,
    originatingThreadId: ctx.MessageThreadId,
    originatingChatType: ctx.ChatType,
    run: {
      agentId,
      agentDir,
      sessionId: sessionIdFinal,
      sessionKey,
      // The message's channel, by the one expression what runs before the run reads it by too (T-1207).
      messageProvider: messageOriginFacts(ctx, sessionCtx).messageProvider,
      agentAccountId: sessionCtx.AccountId,
      groupId: resolveGroupSessionKey(sessionCtx)?.id ?? undefined,
      groupChannel: sessionCtx.GroupChannel?.trim() ?? sessionCtx.GroupSubject?.trim(),
      groupSpace: sessionCtx.GroupSpace?.trim() ?? undefined,
      senderId: sessionCtx.SenderId?.trim() || undefined,
      senderName: sessionCtx.SenderName?.trim() || undefined,
      senderUsername: sessionCtx.SenderUsername?.trim() || undefined,
      senderE164: sessionCtx.SenderE164?.trim() || undefined,
      senderIsOwner: command.senderIsOwner,
      ...(command.isAuthorizedSender ? { senderMayCommand: true as const } : {}),
      ownerAuthoritySource: command.ownerAuthoritySource,
      primaryOperatorTurn: undefined as boolean | undefined,
      sessionFile,
      workspaceDir,
      config: cfg,
      skillsSnapshot,
      provider,
      model,
      authProfileId: authProfileId ?? activePinnedProfileId,
      // An account a default or a rule names is no hand pick: one kept for those (`canon/RULES.md`) stays out.
      authProfileIdSource:
        authProfileId || !activePinnedProfileId ? authProfileIdSource : modelState.pinned ? "user" : "auto",
      ...(effectiveRemovedPinProfileId && hasRemovedDirectModelPin
        ? { pinnedProfileId: effectiveRemovedPinProfileId }
        : sessionPinProfileId
          ? { pinnedProfileId: sessionPinProfileId }
          : {}),
      ...(pickedAccountId ? { pickedAccountId } : {}),
      ...(pickedModel ? { pickedModel: true, ...(pickedByAuto ? { pickedByAuto } : {}) } : {}),
      ...(params.configuredModel && !pickedModel ? { configuredModel: params.configuredModel } : {}),
      ...(params.routedAs ? { routedAs: params.routedAs } : {}),
      ...(operatorPickedModel ? { operatorPickedModel: true } : {}),
      ...(inheritedPickedModel ? { inheritedPickedModel: true } : {}),
      ...(primaryAllowedProfileIds ? { primaryAllowedProfileIds } : {}),
      ...(activePinnedProfileId && !modelState.pinned
        ? { routeAccount: { named: activePinnedProfileId, ...(authProfileId ? { own: authProfileId } : {}) } }
        : {}),
      ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
      ...(effectiveResolvedPool ? { resolvedPool: effectiveResolvedPool } : {}),
      thinkLevel: resolvedThinkLevel,
      attemptThinking: {
        route: modelState.route,
        agentId,
        explicit: turnThinkLevel,
        session: storedThinkLevel,
        ...(!turnThinkLevel && !storedThinkLevel ? { askedModelDefault: resolvedThinkLevel } : {}),
        requestedModel: { provider, model },
        startsOnStandIn,
      },
      ...(priorTrace.length > 0 ? { priorTrace } : {}),
      // A heartbeat has nobody waiting for it: it counts as a turn on another model, so only an off switch reaches it.
      fastMode: chatFastModeOfTurn({
        entry: sessionEntry,
        pinRan: pickedModel,
        onOtherModel: isSentry || startsOnStandIn || routeFellBack,
      }),
      verboseLevel: resolvedVerboseLevel,
      reasoningLevel: resolvedReasoningLevel,
      elevatedLevel: resolvedElevatedLevel,
      execOverrides,
      // The one entry-point resolver, read from the message SENDER -- the owner
      // of this channel turn, exactly as resolveElevatedPermissions reads it.
      // Routed through the shared function so the channel path and the agent RPC
      // can no longer answer the same session two different ways. The level was
      // already resolved up the directive / session / agent ladder into
      // resolvedElevatedLevel, so it is handed over verbatim.
      bashElevated: resolveOwnerExecElevation({
        cfg,
        agentId,
        owner: {
          provider: sessionCtx.Provider?.trim().toLowerCase() ?? ctx.Provider?.trim().toLowerCase() ?? "",
          ctx,
          source: "sender",
        },
        directiveLevel: resolvedElevatedLevel,
      }).defaults,
      // A chat turn has a person in front of it, so exec may raise an approval
      // card here; an unattended entry point is refused by name instead.
      attended: true,
      timeoutMs,
      blockReplyBreak: resolvedBlockStreamingBreak,
      ownerNumbers: command.ownerList.length > 0 ? command.ownerList : undefined,
      clientMessageId: ctx.ClientMessageId ?? sessionCtx.ClientMessageId,
      uiResponse: ctx.UiResponse ?? sessionCtx.UiResponse,
      replyToMessage: Boolean(
        ctx.ReplyToIdFull ??
        ctx.ReplyToId ??
        ctx.ReplyToBody ??
        sessionCtx.ReplyToIdFull ??
        sessionCtx.ReplyToId ??
        sessionCtx.ReplyToBody,
      ),
      inputProvenance: messageOriginFacts(ctx, sessionCtx).inputProvenance,
      extraSystemPrompt: extraSystemPromptParts.join("\n\n") || undefined,
      ...(isReasoningTagProvider(provider) ? { enforceFinalTag: true } : {}),
    },
  };

  // Record owner participation for inbound external messaging channels (Telegram,
  // WhatsApp, etc.). Key strictly off inbound ingress (`Provider`/`Surface`), never
  // the outbound `OriginatingChannel`, so cron/sentry deliveries to Telegram or
  // webchat turns routed to a channel never misattribute participation.
  const inboundChannel = resolveInboundParticipationChannel(ctx, sessionCtx);
  const inboundProvenanceKind =
    ctx.InputProvenance?.kind ??
    sessionCtx.InputProvenance?.kind ??
    messageOriginFacts(ctx, sessionCtx).inputProvenance?.kind;
  const isVerifiedInboundChannelOwnerTurn = shouldRecordInboundChannelParticipation({
    sessionKey,
    senderIsOwner: command.senderIsOwner,
    ownerAuthoritySource: command.ownerAuthoritySource,
    channel: inboundChannel,
    surface: ctx.Surface ?? sessionCtx.Surface,
    provenanceKind: inboundProvenanceKind,
    isSentry: opts?.isSentry,
    trustedRunAuthority: ctx.TrustedRunAuthority,
    senderIsApp: appMessageIsOutside(ctx),
    senderIsSoftware: ctx.SenderIsSoftware,
  });
  if (isVerifiedInboundChannelOwnerTurn) {
    void recordOperatorParticipation({ sessionKey, agentId }).catch((error: unknown) => {
      logVerbose(
        `operator participation index failed for ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  const primaryOperatorTurn =
    !ctx.SenderIsSoftware &&
    !appMessageIsOutside(ctx) &&
    (ctx.PrimaryOperatorTurn === true || isVerifiedInboundChannelOwnerTurn);
  if (primaryOperatorTurn) {
    followupRun.run.primaryOperatorTurn = true;
  }

  if (!opts?.isSentry) {
    noteTurnMessage(sessionKey);
  }

  const { runReplyAgent } = await loadAgentRunnerRuntime();
  return runReplyAgent({
    commandBody: prefixedCommandBody,
    followupRun,
    queueKey,
    resolvedQueue,
    shouldSteer,
    shouldFollowup,
    isActive,
    isRunActive: () => isEmbeddedPiRunActive(sessionIdFinal),
    isStreaming,
    opts,
    typing,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    defaultModel,
    agentCfgContextTokens: agentCfg?.contextTokens,
    resolvedVerboseLevel: resolvedVerboseLevel ?? "off",
    isNewSession,
    blockStreamingEnabled,
    blockReplyChunking,
    resolvedBlockStreamingBreak,
    sessionCtx,
    shouldInjectGroupIntro,
    typingMode,
  });
}
