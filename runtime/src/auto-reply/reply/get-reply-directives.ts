import { randomUUID } from "node:crypto";
import { listAgentEntries } from "../../agents/agent-scope.js";
import {
  formatPinnedMissingExtensionRefusal,
  pinnedMissingExtensionTitle,
} from "../../agents/auth-profiles/extension-ready.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { ExecToolDefaults } from "../../agents/bash-tools.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { pinnedChoiceNeedsSignIn } from "../../agents/model-auth.js";
import { formatTerminalModelFailureForUser } from "../../agents/model-fallback-failure.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import { poolRefusalCard, refusalCard, withRefusalCard } from "../../agents/no-answer/refusal-card.js";
import {
  noModelToRunOnFailure,
  poolWithoutChatAccountReason,
  unlistedPickFailure,
} from "../../agents/no-model-failure.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { formatRemovedPinnedAccountRefusal } from "../../agents/routing/removed-account-refusal.js";
import { poolRefusalMessageForAudience, type ResolvedRoute } from "../../agents/routing/router.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import type { SkillCommandSpec } from "../../agents/skills.js";
import { readTurnUseContextOfRun } from "../../agents/turn-use-context-of-run.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { formatModelSwitchEvent as formatModelSwitchEventText } from "../../sessions/settings-change.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isNonUserReplyTurn } from "../command-auth.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import type { ElevatedLevel, ReasoningLevel, ThinkLevel, VerboseLevel } from "../thinking.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { resolveBlockStreamingChunking } from "./block-streaming.js";
import { isBtwRequestText } from "./btw-command.js";
import { canUseBasicChannelCommand } from "./command-gates.js";
import { buildCommandContext } from "./commands-context.js";
import { type InlineDirectives, parseInlineDirectives } from "./directive-handling.parse.js";
import { canPersistInternalExecDirective } from "./directive-handling.shared.js";
import { CONTACT_FAILURE_TEXT, recordContactFailure } from "./failure-reply.js";
import { applyInlineDirectiveOverrides } from "./get-reply-directives-apply.js";
import {
  clearExecInlineDirectives,
  clearInlineDirectives,
  keepBasicChannelDirectives,
} from "./get-reply-directives-utils.js";
import { defaultGroupActivation, resolveGroupRequireMention } from "./groups.js";
import { inboundReaderIsContact } from "./inbound-turn-use.js";
import { CURRENT_MESSAGE_MARKER, stripMentions, stripStructuralPrefixes } from "./mentions.js";
import { createModelSelectionState, resolveContextTokens } from "./model-selection.js";
import { formatElevatedUnavailableMessage, resolveElevatedPermissions } from "./reply-elevated.js";
import { stripInlineStatus } from "./reply-inline.js";
import type { TypingController } from "./typing.js";

type AgentDefaults = NonNullable<PlayerOneConfig["agents"]>["defaults"];
type ExecOverrides = Pick<ExecToolDefaults, "host" | "security" | "ask" | "node">;

let commandsRegistryPromise: Promise<typeof import("../commands-registry.runtime.js")> | null = null;
let skillCommandsPromise: Promise<typeof import("../skill-commands.runtime.js")> | null = null;

function loadCommandsRegistry() {
  commandsRegistryPromise ??= import("../commands-registry.runtime.js");
  return commandsRegistryPromise;
}

function loadSkillCommands() {
  skillCommandsPromise ??= import("../skill-commands.runtime.js");
  return skillCommandsPromise;
}

export type ReplyDirectiveContinuation = {
  commandSource: string;
  command: ReturnType<typeof buildCommandContext>;
  allowTextCommands: boolean;
  skillCommands?: SkillCommandSpec[];
  directives: InlineDirectives;
  cleanedBody: string;
  messageProviderKey: string;
  elevatedEnabled: boolean;
  elevatedAllowed: boolean;
  elevatedFailures: Array<{ gate: string; key: string }>;
  defaultActivation: ReturnType<typeof defaultGroupActivation>;
  resolvedThinkLevel: ThinkLevel | undefined;
  resolvedFastMode: boolean;
  resolvedVerboseLevel: VerboseLevel | undefined;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel: ElevatedLevel;
  execOverrides?: ExecOverrides;
  blockStreamingEnabled: boolean;
  blockReplyChunking?: {
    minChars: number;
    maxChars: number;
    breakPreference: "paragraph" | "newline" | "sentence";
    flushOnParagraph?: boolean;
  };
  resolvedBlockStreamingBreak: "text_end" | "message_end";
  provider: string;
  model: string;
  modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  contextTokens: number;
  inlineStatusRequested: boolean;
  directiveAck?: ReplyPayload;
  perMessageQueueMode?: InlineDirectives["queueMode"];
  perMessageQueueOptions?: {
    debounceMs?: number;
    cap?: number;
    dropPolicy?: InlineDirectives["dropPolicy"];
  };
};

function resolveExecOverrides(params: {
  directives: InlineDirectives;
  sessionEntry?: SessionEntry;
  allowDirectiveOverrides: boolean;
}): ExecOverrides | undefined {
  const host =
    (params.allowDirectiveOverrides ? params.directives.execHost : undefined) ??
    (params.sessionEntry?.execHost as ExecOverrides["host"]);
  const security =
    (params.allowDirectiveOverrides ? params.directives.execSecurity : undefined) ??
    (params.sessionEntry?.execSecurity as ExecOverrides["security"]);
  const ask =
    (params.allowDirectiveOverrides ? params.directives.execAsk : undefined) ??
    (params.sessionEntry?.execAsk as ExecOverrides["ask"]);
  const node =
    (params.allowDirectiveOverrides ? params.directives.execNode : undefined) ?? params.sessionEntry?.execNode;
  if (!host && !security && !ask && !node) {
    return undefined;
  }
  return { host, security, ask, node };
}

export type ReplyDirectiveResult =
  | { kind: "reply"; reply: ReplyPayload | ReplyPayload[] | undefined }
  | { kind: "continue"; result: ReplyDirectiveContinuation };

export async function resolveReplyDirectives(params: {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  agentCfg: AgentDefaults;
  sessionCtx: TemplateContext;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  sessionScope: Parameters<typeof applyInlineDirectiveOverrides>[0]["sessionScope"];
  groupResolution: Parameters<typeof resolveGroupRequireMention>[0]["groupResolution"];
  isGroup: boolean;
  triggerBodyNormalized: string;
  commandAuthorized: boolean;
  defaultProvider: string;
  /** The route's model; undefined when the route names none (no provider connected). */
  defaultModel: string | undefined;
  /**
   * The default the chat has once a pick took the account it is on away: a `/model` naming it goes back to it. The two
   * above when left out.
   */
  defaultAfterPick?: { provider: string; model: string | undefined };
  aliasIndex: ModelAliasIndex;
  /** The route the defaults came from, for its per-entry thinking levels. */
  route?: ResolvedRoute;
  provider: string;
  model: string | undefined;
  hasResolvedSentryModelOverride: boolean;
  /** The reply's model is the one the operator set for this channel. */
  channelModelApplied?: boolean;
  typing: TypingController;
  opts?: GetReplyOptions;
  skillFilter?: string[];
}): Promise<ReplyDirectiveResult> {
  const {
    ctx,
    cfg,
    agentId,
    agentCfg,
    agentDir,
    workspaceDir,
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
    route,
    provider: initialProvider,
    model: initialModel,
    hasResolvedSentryModelOverride,
    typing,
    opts,
    skillFilter,
  } = params;
  const pickDefault = params.defaultAfterPick ?? { provider: defaultProvider, model: defaultModel };
  const agentEntry = listAgentEntries(cfg).find((entry) => normalizeAgentId(entry.id) === normalizeAgentId(agentId));
  let provider = initialProvider;
  let model = initialModel;

  // Prefer CommandBody/RawBody (clean message without structural context) for directive parsing.
  // Keep `Body`/`BodyStripped` as the best-available prompt text (may include context).
  const commandSource =
    sessionCtx.BodyForCommands ??
    sessionCtx.CommandBody ??
    sessionCtx.RawBody ??
    sessionCtx.Transcript ??
    sessionCtx.BodyStripped ??
    sessionCtx.Body ??
    ctx.BodyForCommands ??
    ctx.CommandBody ??
    ctx.RawBody ??
    "";
  const promptSource = sessionCtx.BodyForAgent ?? sessionCtx.BodyStripped ?? sessionCtx.Body ?? "";
  const commandText = commandSource || promptSource;
  const command = buildCommandContext({
    ctx,
    cfg,
    agentId,
    sessionKey,
    isGroup,
    triggerBodyNormalized,
    commandAuthorized,
  });
  const directivesDisabled = isNonUserReplyTurn(ctx, opts) || ctx.UiResponse !== undefined;
  const allowTextCommands = directivesDisabled
    ? false
    : shouldHandleTextCommands({
        cfg,
        surface: command.surface,
        commandSource: ctx.CommandSource,
      });
  const commandTextHasSlash = !directivesDisabled && commandText.includes("/");
  const reservedCommands = new Set<string>();
  if (commandTextHasSlash) {
    const { listChatCommands } = await loadCommandsRegistry();
    for (const chatCommand of listChatCommands()) {
      for (const alias of chatCommand.textAliases) {
        reservedCommands.add(alias.replace(/^\//, "").toLowerCase());
      }
    }
  }

  const rawAliases = commandTextHasSlash
    ? Object.values(cfg.agents?.defaults?.models ?? {})
        .map((entry) => entry.alias?.trim())
        .filter((alias): alias is string => Boolean(alias))
        .filter((alias) => !reservedCommands.has(alias.toLowerCase()))
    : [];

  // Only load workspace skill commands when we actually need them to filter aliases.
  // This avoids scanning skills for messages that only use plain text with no slash syntax.
  const skillCommands =
    allowTextCommands && commandTextHasSlash && rawAliases.length > 0
      ? (await loadSkillCommands()).listSkillCommandsForWorkspace({
          workspaceDir,
          cfg,
          skillFilter,
          sessionKey,
          agentId,
        })
      : [];
  for (const command of skillCommands) {
    reservedCommands.add(command.name.toLowerCase());
  }

  const configuredAliases = rawAliases.filter((alias) => !reservedCommands.has(alias.toLowerCase()));
  const allowBasicCommands = canUseBasicChannelCommand(command);
  const allowStatusDirective = allowTextCommands && allowBasicCommands;
  const existingBody = sessionCtx.BodyStripped ?? sessionCtx.Body ?? "";
  let parsedDirectives = directivesDisabled
    ? clearInlineDirectives(commandText)
    : parseInlineDirectives(commandText, {
        modelAliases: configuredAliases,
        allowStatusDirective,
      });
  const hasInlineStatus =
    !directivesDisabled && parsedDirectives.hasStatusDirective && parsedDirectives.cleaned.trim().length > 0;
  if (hasInlineStatus) {
    parsedDirectives = {
      ...parsedDirectives,
      hasStatusDirective: false,
    };
  }
  if (!directivesDisabled && isGroup && ctx.WasMentioned !== true && parsedDirectives.hasElevatedDirective) {
    if (parsedDirectives.elevatedLevel !== "off") {
      parsedDirectives = {
        ...parsedDirectives,
        hasElevatedDirective: false,
        elevatedLevel: undefined,
        rawElevatedLevel: undefined,
      };
    }
  }
  if (!directivesDisabled && isGroup && ctx.WasMentioned !== true && parsedDirectives.hasExecDirective) {
    if (parsedDirectives.execSecurity !== "deny") {
      parsedDirectives = clearExecInlineDirectives(parsedDirectives);
    }
  }
  const hasInlineDirective =
    !directivesDisabled &&
    (parsedDirectives.hasThinkDirective ||
      parsedDirectives.hasVerboseDirective ||
      parsedDirectives.hasFastDirective ||
      parsedDirectives.hasReasoningDirective ||
      parsedDirectives.hasElevatedDirective ||
      parsedDirectives.hasExecDirective ||
      parsedDirectives.hasModelDirective ||
      parsedDirectives.hasQueueDirective);
  if (hasInlineDirective) {
    const stripped = stripStructuralPrefixes(parsedDirectives.cleaned);
    const noMentions = isGroup ? stripMentions(stripped, ctx, cfg, agentId) : stripped;
    if (noMentions.trim().length > 0) {
      const directiveOnlyCheck = parseInlineDirectives(noMentions, {
        modelAliases: configuredAliases,
      });
      if (directiveOnlyCheck.cleaned.trim().length > 0) {
        const allowInlineStatus = parsedDirectives.hasStatusDirective && allowTextCommands && allowBasicCommands;
        parsedDirectives = allowInlineStatus
          ? {
              ...clearInlineDirectives(parsedDirectives.cleaned),
              hasStatusDirective: true,
            }
          : clearInlineDirectives(parsedDirectives.cleaned);
      }
    }
  }
  // Use command.isAuthorizedSender (resolved authorization) instead of raw commandAuthorized
  // to ensure inline directives work when commands.allowFrom grants access (e.g., LINE).
  // Allowed channel senders still keep read-only /model and /status when an owner list is set.
  let directives =
    !directivesDisabled && command.isAuthorizedSender
      ? parsedDirectives
      : directivesDisabled
        ? clearInlineDirectives(commandText)
        : allowBasicCommands
          ? keepBasicChannelDirectives(parsedDirectives, { allowStatusDirective })
          : {
              ...clearExecInlineDirectives(parsedDirectives),
              hasThinkDirective: false,
              hasVerboseDirective: false,
              hasFastDirective: false,
              hasReasoningDirective: false,
              hasElevatedDirective: false,
              elevatedLevel: undefined,
              rawElevatedLevel: undefined,
              hasStatusDirective: false,
              hasModelDirective: false,
              hasQueueDirective: false,
              queueReset: false,
            };
  let cleanedBody = directivesDisabled
    ? existingBody || commandText
    : (() => {
        if (!existingBody) {
          return parsedDirectives.cleaned;
        }
        if (!sessionCtx.CommandBody && !sessionCtx.RawBody) {
          return parseInlineDirectives(existingBody, {
            modelAliases: configuredAliases,
            allowStatusDirective,
          }).cleaned;
        }

        const markerIndex = existingBody.indexOf(CURRENT_MESSAGE_MARKER);
        if (markerIndex < 0) {
          return parseInlineDirectives(existingBody, {
            modelAliases: configuredAliases,
            allowStatusDirective,
          }).cleaned;
        }

        const head = existingBody.slice(0, markerIndex + CURRENT_MESSAGE_MARKER.length);
        const tail = existingBody.slice(markerIndex + CURRENT_MESSAGE_MARKER.length);
        const cleanedTail = parseInlineDirectives(tail, {
          modelAliases: configuredAliases,
          allowStatusDirective,
        }).cleaned;
        return `${head}${cleanedTail}`;
      })();

  if (!directivesDisabled && allowStatusDirective) {
    cleanedBody = stripInlineStatus(cleanedBody).cleaned;
  }

  if (!directivesDisabled) {
    sessionCtx.BodyForAgent = cleanedBody;
    sessionCtx.Body = cleanedBody;
    sessionCtx.BodyStripped = cleanedBody;
  }

  const messageProviderKey = sessionCtx.Provider?.trim().toLowerCase() ?? ctx.Provider?.trim().toLowerCase() ?? "";
  const elevated = resolveElevatedPermissions({
    cfg,
    agentId,
    ctx,
    provider: messageProviderKey,
  });
  const elevatedEnabled = elevated.enabled;
  const elevatedAllowed = elevated.allowed;
  const elevatedFailures = elevated.failures;
  if (directives.hasElevatedDirective && (!elevatedEnabled || !elevatedAllowed)) {
    typing.cleanup();
    const trigger = opts?.isSentry ? "heartbeat" : "user";
    if (
      isGroup ||
      !command.isAuthorizedSender ||
      (!isInternalMessageChannel(command.channel) && !command.senderIsOwner) ||
      inboundReaderIsContact({ ctx, cfg, sessionKey, sessionCtx, trigger })
    ) {
      return {
        kind: "reply",
        reply: { text: "Elevated mode is not available here." },
      };
    }
    const runtimeSandboxed = resolveSandboxRuntimeStatus({
      cfg,
      sessionKey: ctx.SessionKey,
    }).sandboxed;
    return {
      kind: "reply",
      reply: {
        text: formatElevatedUnavailableMessage({
          runtimeSandboxed,
          failures: elevatedFailures,
          sessionKey: ctx.SessionKey,
        }),
      },
    };
  }

  const requireMention = resolveGroupRequireMention({
    cfg,
    ctx: sessionCtx,
    groupResolution,
  });
  const defaultActivation = defaultGroupActivation(requireMention);
  let resolvedThinkLevel = directives.thinkLevel ?? (sessionEntry?.thinkingLevel as ThinkLevel | undefined);
  const resolvedFastMode =
    directives.fastMode ??
    (model
      ? resolveFastModeState({
          cfg,
          provider,
          model,
          agentId,
          sessionEntry,
        }).enabled
      : false);

  const resolvedVerboseLevel =
    directives.verboseLevel ??
    (sessionEntry?.verboseLevel as VerboseLevel | undefined) ??
    (agentCfg?.verboseDefault as VerboseLevel | undefined);
  let resolvedReasoningLevel: ReasoningLevel =
    directives.reasoningLevel ?? (sessionEntry?.reasoningLevel as ReasoningLevel | undefined) ?? "off";
  const agentReasoningDefault = agentEntry?.reasoningDefault as ReasoningLevel | undefined;
  const hasAgentReasoningDefault = agentReasoningDefault !== undefined;
  const canUseElevatedDirective = isInternalMessageChannel(command.channel) || command.senderIsOwner === true;
  const resolvedElevatedLevel = elevatedAllowed
    ? ((canUseElevatedDirective ? directives.elevatedLevel : undefined) ??
      (sessionEntry?.elevatedLevel as ElevatedLevel | undefined) ??
      (agentCfg?.elevatedDefault as ElevatedLevel | undefined) ??
      "on")
    : "off";
  const resolvedBlockStreaming =
    opts?.disableBlockStreaming === true
      ? "off"
      : opts?.disableBlockStreaming === false
        ? "on"
        : agentCfg?.blockStreamingDefault === "on"
          ? "on"
          : "off";
  const resolvedBlockStreamingBreak: "text_end" | "message_end" =
    agentCfg?.blockStreamingBreak === "message_end" ? "message_end" : "text_end";
  const blockStreamingEnabled = resolvedBlockStreaming === "on" && opts?.disableBlockStreaming !== true;
  const blockReplyChunking = blockStreamingEnabled
    ? resolveBlockStreamingChunking(cfg, sessionCtx.Provider, sessionCtx.AccountId)
    : undefined;

  const modelState = await createModelSelectionState({
    ...(params.channelModelApplied ? { channelModelApplied: true as const } : {}),
    cfg,
    agentId,
    agentCfg,
    sessionEntry,
    sessionStore,
    sessionKey,
    parentSessionKey: ctx.ParentSessionKey,
    storePath,
    defaultProvider,
    defaultModel,
    provider,
    model,
    hasModelDirective: directives.hasModelDirective,
    hasResolvedSentryModelOverride,
    ...(opts?.isSentry === true ? { isSentry: true } : {}),
    route,
    ...(isBtwRequestText(command.commandBodyNormalized) ? { sideQuestion: true } : {}),
  });
  provider = modelState.provider;
  const directTurnOutside = (() => {
    try {
      return (
        readTurnUseContextOfRun({
          sessionKey,
          trigger: "user",
          messageChannel: ctx.OriginatingChannel ?? sessionCtx.Surface ?? sessionCtx.Provider,
          messageProvider: sessionCtx.Provider,
          senderIsOwner: command.senderIsOwner,
          ownerAuthoritySource: command.ownerAuthoritySource,
        }).outside === true
      );
    } catch {
      return true;
    }
  })();
  // Refused before any run: read by the same rule as a run that failed (`failure-reply.ts`).
  const refuse = (error: unknown, reason: string, shown = reason): ReplyDirectiveResult => {
    typing.cleanup();
    const contact = inboundReaderIsContact({
      ctx,
      cfg,
      sessionKey,
      sessionCtx,
      trigger: opts?.isSentry ? "heartbeat" : "user",
    });
    if (contact) {
      recordContactFailure({ sessionKey, runId: opts?.runId ?? randomUUID(), error, message: reason });
    }
    return { kind: "reply", reply: { text: contact ? CONTACT_FAILURE_TEXT : shown, isError: true } };
  };
  // The error is for the owner's card alone (`recordContactFailure`): the chat reads the sentence.
  const refuseForPool = (reason: string): ReplyDirectiveResult =>
    refuse(
      withRefusalCard(new Error(reason), poolRefusalCard(route ?? {}, reason)),
      reason,
      poolRefusalMessageForAudience(reason, directTurnOutside),
    );
  const directPoolRefusal =
    route?.source === "none" && route.poolRefused ? route.reason : modelState.poolStoreUnavailableRefusal;
  if (directPoolRefusal) {
    return refuseForPool(directPoolRefusal);
  }
  // Nothing names a model: no route (no provider connected), no chat pin, no
  // channel or sentry override. Refuse here, before any directive or command
  // runs against a model and before anything is dispatched, with the terminal
  // failure every other turn path gives (the auth arm, naming no provider).
  if (!modelState.model) {
    if (modelState.removedDirectPin) {
      const removed = formatRemovedPinnedAccountRefusal(modelState.removedDirectPin.record);
      return refuse(
        withRefusalCard(
          new Error(removed),
          refusalCard("Pinned account was removed", removed, {
            reason: "picked_account_removed",
            removedAt: modelState.removedDirectPin.record.removedAt,
          }),
        ),
        `⚠️ Pinned account was removed. ${removed}`,
      );
    }
    if (modelState.missingExtensionPin) {
      const { credential } = modelState.missingExtensionPin;
      return refuse(
        undefined,
        `⚠️ ${pinnedMissingExtensionTitle(credential)}. ${formatPinnedMissingExtensionRefusal(credential)}`,
      );
    }
    if (route?.source === "none" && route.removedAccountRefused) {
      return refuse(
        withRefusalCard(
          new Error(route.reason),
          refusalCard("The account in your routing was removed", route.reason, {
            reason: "route_account_removed",
          }),
        ),
        route.reason,
      );
    }
    if (modelState.waitingPickAlone) {
      const unlisted = unlistedPickFailure({
        store: ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
        profileId: modelState.waitingPickAlone,
        turn: { outside: directTurnOutside },
      });
      return refuse(unlisted, formatTerminalModelFailureForUser(unlisted));
    }
    const failure = noModelToRunOnFailure(cfg, route);
    const text = formatTerminalModelFailureForUser(failure);
    // Words that name a pool are the owner's alone.
    const namesPool = poolWithoutChatAccountReason(route) !== undefined;
    return refuse(failure, text, namesPool ? poolRefusalMessageForAudience(text, directTurnOutside) : text);
  }
  model = modelState.model;
  // The chat's level was chosen for its picked model: one that answers in its place runs at its own.
  if (modelState.standsInForPick) {
    resolvedThinkLevel = directives.thinkLevel;
  }
  const resolvedThinkLevelWithDefault =
    resolvedThinkLevel ??
    (await modelState.resolveDefaultThinkingLevel()) ??
    (agentCfg?.thinkingDefault as ThinkLevel | undefined);

  // When neither directive nor session set reasoning, default to model capability
  // (e.g. OpenRouter with reasoning: true). Skip auto-enabling when thinking is
  // active, including model-inferred defaults, or internal thinking blocks can
  // be emitted as visible "Reasoning:" messages.
  const reasoningExplicitlySet =
    directives.reasoningLevel !== undefined ||
    (sessionEntry?.reasoningLevel !== undefined && sessionEntry?.reasoningLevel !== null);
  const thinkingActive = resolvedThinkLevelWithDefault !== "off";
  if (!reasoningExplicitlySet && resolvedReasoningLevel === "off" && !thinkingActive) {
    if (hasAgentReasoningDefault) {
      resolvedReasoningLevel = agentReasoningDefault;
    } else {
      resolvedReasoningLevel = await modelState.resolveDefaultReasoningLevel();
    }
  }

  let contextTokens = resolveContextTokens({
    cfg,
    agentCfg,
    provider,
    model,
  });

  const initialModelLabel = `${provider}/${model}`;
  // Canonical text shared with the sessions.patch path (settings-change.ts).
  const formatModelSwitchEvent = formatModelSwitchEventText;
  const isModelListAlias =
    directives.hasModelDirective &&
    ["status", "list"].includes(directives.rawModelDirective?.trim().toLowerCase() ?? "");
  const effectiveModelDirective = isModelListAlias ? undefined : directives.rawModelDirective;

  const inlineStatusRequested = hasInlineStatus && allowTextCommands && allowBasicCommands;

  const applyResult = await applyInlineDirectiveOverrides({
    ctx,
    cfg,
    agentId,
    agentDir,
    agentCfg,
    agentEntry,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    sessionScope,
    isGroup,
    allowTextCommands,
    command,
    directives,
    messageProviderKey,
    elevatedEnabled,
    elevatedAllowed,
    elevatedFailures,
    defaultProvider: pickDefault.provider,
    defaultModel: pickDefault.model,
    aliasIndex: params.aliasIndex,
    provider,
    model,
    modelState,
    initialModelLabel,
    formatModelSwitchEvent,
    resolvedElevatedLevel,
    defaultActivation: () => defaultActivation,
    contextTokens,
    effectiveModelDirective,
    typing,
  });
  if (applyResult.kind === "reply") {
    return { kind: "reply", reply: applyResult.reply };
  }
  directives = applyResult.directives;
  provider = applyResult.provider;
  model = applyResult.model;
  contextTokens = applyResult.contextTokens;
  // A message of commands only that repeats one (`/model x /model y`) gets here with its model just set, after the
  // chat's own pick was checked: while the pools can't be read, a model that needs a sign-in stops here too.
  if (
    route?.poolStoreUnavailableFenced &&
    directives.hasModelDirective &&
    !isModelListAlias &&
    pinnedChoiceNeedsSignIn({
      provider,
      profileId: directives.rawModelProfile,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      cfg,
    })
  ) {
    return refuseForPool(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  }
  const { directiveAck, perMessageQueueMode, perMessageQueueOptions } = applyResult;
  const allowExecDirectiveOverrides =
    command.isAuthorizedSender &&
    canPersistInternalExecDirective({
      surface: ctx.Surface || ctx.Provider || command.channel || undefined,
      gatewayClientScopes: ctx.GatewayClientScopes,
      senderIsOwner: command.senderIsOwner,
    });
  const execOverrides = resolveExecOverrides({
    directives,
    sessionEntry,
    allowDirectiveOverrides: allowExecDirectiveOverrides,
  });

  return {
    kind: "continue",
    result: {
      commandSource: commandText,
      command,
      allowTextCommands,
      skillCommands,
      directives,
      cleanedBody,
      messageProviderKey,
      elevatedEnabled,
      elevatedAllowed,
      elevatedFailures,
      defaultActivation,
      resolvedThinkLevel: resolvedThinkLevelWithDefault,
      resolvedFastMode,
      resolvedVerboseLevel,
      resolvedReasoningLevel,
      resolvedElevatedLevel,
      execOverrides,
      blockStreamingEnabled,
      blockReplyChunking,
      resolvedBlockStreamingBreak,
      provider,
      model,
      modelState,
      contextTokens,
      inlineStatusRequested,
      directiveAck,
      perMessageQueueMode,
      perMessageQueueOptions,
    },
  };
}
