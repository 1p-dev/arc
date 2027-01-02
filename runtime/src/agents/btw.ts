import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessageEvent,
  ThinkingLevel as SimpleThinkingLevel,
  Message,
  Model,
  UserMessage,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createRemoteSpeakerResolver } from "../a2a/conversation/speaker-label.js";
import type { ReasoningLevel, ThinkLevel } from "../auto-reply/thinking.js";
import type { GetReplyOptions, ReplyPayload } from "../auto-reply/types.js";
import { profilesRefusingModel } from "../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions, type SessionEntry } from "../config/sessions.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { readSessionProjectId } from "../projects/pool-read.js";
import { autoPinOrigin } from "../sessions/auto-model-pin.js";
import {
  isNonSandboxedAccountFailoverEntry,
  isOutsideTurnHiddenSystemEntry,
  redactFailedRestartResumeMessageForNonOwner,
} from "../sessions/owner-failure-redaction.js";
import { originOfSessionRow } from "../sessions/session-origin.js";
import { isCardOnlySystemEntry } from "../sessions/system-entry-reader.js";
import { refuseTranscriptLink } from "../sessions/transcript-file.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { resolveNextRecommendedModel, resolveSessionAgentId, type RunModelChoice } from "./agent-scope.js";
import { isAccountResting } from "./auth-profiles/account-rest.js";
import { withoutAgentNamedAccount } from "./auth-profiles/drop-agent-named-account.js";
import {
  formatPinnedMissingExtensionRefusal,
  mayCredentialExtensionServe,
  pinnedAccountMissingExtension,
} from "./auth-profiles/extension-ready.js";
import { leaveOutUnservingPick } from "./auth-profiles/leave-out-unserving-pick.js";
import { accountOffMessage, namedAccountOff } from "./auth-profiles/named-account-off.js";
import {
  parsePinnedModelOverride,
  resolvePayerAffinityProfiles,
  resolveStoredSessionPinProfileId,
} from "./auth-profiles/payer-affinity.js";
import { accountsPickMayAsk, pickedAccountOffAlone, pickedAccountToHold } from "./auth-profiles/picked-account-hold.js";
import { placeMovingSession } from "./auth-profiles/place-moving-session.js";
import { sessionAccountSource } from "./auth-profiles/place-session-account.js";
import { planOwnStopMatcher } from "./auth-profiles/plan-own-stop.js";
import { selectAuthProfile } from "./auth-profiles/select.js";
import { resolveSessionAuthProfileOverride } from "./auth-profiles/session-override.js";
import { staysOnItsAccount } from "./auth-profiles/stays-on-account.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import {
  classifyProviderAccountFailure,
  createDirectProviderAccountFailureReporter,
  isAbortLikeError,
  toDirectProviderError,
} from "./cooldown/provider-account-failure.js";
import { FailoverError } from "./failover-error.js";
import { accountsWithoutSignIn, getApiKeyForModel, requireApiKeyUnlessAwsSdk } from "./model-auth.js";
import { recordModelRefusal } from "./model-refusal.js";
import { resolveModelRefFromString } from "./model-selection.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";
import { streamSimple } from "./pi-api-registry.js";
import { EmbeddedBlockChunker, type BlockReplyChunking } from "./pi-embedded-block-chunker.js";
import { resolveModelWithRegistry } from "./pi-embedded-runner/model.js";
import { getActiveEmbeddedRunSnapshot } from "./pi-embedded-runner/runs.js";
import { annotateIncomingTeamChatMessagesForModel } from "./pi-embedded-runner/team-chat-model-context.js";
import { mapThinkingLevel } from "./pi-embedded-runner/utils.js";
import { discoverAuthStorage, discoverModels } from "./pi-model-discovery.js";
import { isOutsideOwnerViewTurn, withholdsMemoryNotes, withholdsOperatorFacts } from "./prompt/operator-section.js";
import { chatProviderOffFailure } from "./provider-off.js";
import { withStreamAuthProfileId } from "./providers/served-model-capture.js";
import { switchedOffRouterOf } from "./providers/switched-off.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "./routing/active-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./routing/pool-fence-seen.js";
import {
  entryWithoutWaitingPick,
  formatRemovedPinnedAccountRefusal,
  removedDirectAccountRecordIfSingleStore,
  removedDirectSessionPin,
  namedUserAccountPinOf,
} from "./routing/removed-account-refusal.js";
import { routeAccounts } from "./routing/route-accounts.js";
import { type ResolvedRoute, resolveRoute } from "./routing/router.js";
import { type ResolvedPoolRef, resolvedPoolOfRoute } from "./routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "./sandbox/runtime-status.js";
import { stripToolResultDetails } from "./session-transcript-repair.js";
import { sideQuestionHarnessModel, sideQuestionHarnessPayer } from "./side-question-payer.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";
import { finalizeSystemMessagesForModel, prepareSystemMessagesForModel } from "./system-message-context.js";
import { sandboxedAccountRef, withStandInsInErrors } from "./tools/sandboxed-profile-ids.js";
import { runForSandboxedReader } from "./turn-use-scope.js";

type SessionManagerLike = {
  getLeafEntry?: () => {
    id?: string;
    type?: string;
    parentId?: string | null;
    message?: { role?: string };
  } | null;
  branch?: (parentId: string) => void;
  resetLeaf?: () => void;
  buildSessionContext: () => { messages?: unknown[] };
};

function collectTextContent(content: Array<{ type?: string; text?: string }>): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function collectThinkingContent(content: Array<{ type?: string; thinking?: string }>): string {
  return content
    .filter((part): part is { type: "thinking"; thinking: string } => part.type === "thinking")
    .map((part) => part.thinking)
    .join("");
}

function buildBtwSystemPrompt(): string {
  return [
    "You are answering an ephemeral /btw side question about the current conversation.",
    "Use the conversation only as background context.",
    "Answer only the side question in the last user message.",
    "Do not continue, resume, or complete any unfinished task from the conversation.",
    "Do not emit tool calls, pseudo-tool calls, shell commands, file writes, patches, or code unless the side question explicitly asks for them.",
    "Do not say you will continue the main task after answering.",
    "If the question can be answered briefly, answer briefly.",
  ].join("\n");
}

function buildBtwQuestionPrompt(question: string, inFlightPrompt?: string): string {
  const lines = [
    "Answer this side question only.",
    "Ignore any unfinished task in the conversation while answering it.",
  ];
  const trimmedPrompt = inFlightPrompt?.trim();
  if (trimmedPrompt) {
    lines.push(
      "",
      "Current in-flight main task request for background context only:",
      "<in_flight_main_task>",
      // Words of its own that spell one of these tags stay words.
      trimmedPrompt.replace(/<(?=\s*\/?\s*(?:in_flight_main_task|btw_side_question)\b)/gi, "("),
      "</in_flight_main_task>",
      "Do not continue or complete that task while answering the side question.",
    );
  }
  lines.push("", "<btw_side_question>", question.trim(), "</btw_side_question>");
  return lines.join("\n");
}

/**
 * What the side question's model reads of the chat: its user and assistant messages, an outside sender's or a
 * teammate's under their label, and the context the runtime wrote in front of a message (when it came, and who wrote it
 * on a channel), which the transcript keeps as a record of its own. User messages in a row are one message, as a
 * provider that wants the roles to alternate needs them, each text a paragraph of its own.
 */
function toSimpleContextMessages(
  messages: unknown[],
  sessionKey: string | undefined,
  opts?: {
    redactRestartResumeFailures?: boolean;
    dropNonSandboxedAccountFailovers?: boolean;
    omitOutsideTurnNotices?: boolean;
  },
): Message[] {
  const redactRestartResumeFailures = opts?.redactRestartResumeFailures === true;
  const dropNonSandboxedAccountFailovers = opts?.dropNonSandboxedAccountFailovers === true;
  const omitOutsideTurnNotices = opts?.omitOutsideTurnNotices === true;
  const contextMessages = messages.flatMap((message): AgentMessage[] => {
    const row = message as { role?: unknown; customType?: unknown } | null | undefined;
    // A card for the owner alone is not for a model.
    if (
      row &&
      (isCardOnlySystemEntry(row) ||
        (dropNonSandboxedAccountFailovers && isNonSandboxedAccountFailoverEntry(row)) ||
        (omitOutsideTurnNotices && isOutsideTurnHiddenSystemEntry(row)))
    ) {
      return [];
    }
    if (row?.role === "user" || row?.role === "assistant") {
      return [
        (redactRestartResumeFailures ? redactFailedRestartResumeMessageForNonOwner(message) : message) as AgentMessage,
      ];
    }
    const context = row?.role === "custom" && row.customType === INBOUND_CONTEXT_CUSTOM_TYPE;
    return context ? [{ ...(message as AgentMessage), role: "user" } as AgentMessage] : [];
  });
  const labeled = prepareSystemMessagesForModel(
    annotateIncomingTeamChatMessagesForModel(contextMessages, createRemoteSpeakerResolver(sessionKey)),
  );
  const alternating: AgentMessage[] = [];
  for (const message of labeled) {
    const previous = alternating.at(-1);
    if (message.role === "user" && previous?.role === "user") {
      alternating[alternating.length - 1] = {
        role: "user",
        content: [...contentBlocks(previous.content), ...contentBlocks(message.content)],
        timestamp: message.timestamp,
      };
    } else {
      alternating.push(message);
    }
  }
  return stripToolResultDetails(finalizeSystemMessagesForModel(alternating)) as Message[];
}

function contentBlocks(content: UserMessage["content"]): Exclude<UserMessage["content"], string> {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/**
 * Go back to the last thing the agent said or did, or to a compaction: what was written after it is a message nothing
 * answered, with the runtime's notes in front of it and behind it, or notices nobody has read yet. Left there, it would
 * stand right in front of the question and read as the question's.
 */
function leaveOutWhatNothingAnswered(sessionManager: SessionManagerLike): void {
  for (let leaf = sessionManager.getLeafEntry?.(); leaf; leaf = sessionManager.getLeafEntry?.()) {
    const role = leaf.message?.role;
    if (role === "assistant" || role === "toolResult" || leaf.type === "compaction") {
      return;
    }
    if (!leaf.parentId || !sessionManager.branch) {
      sessionManager.resetLeaf?.();
      return;
    }
    sessionManager.branch(leaf.parentId);
  }
}

function resolveSimpleThinkingLevel(level?: ThinkLevel): SimpleThinkingLevel | undefined {
  if (!level || level === "off") {
    return undefined;
  }
  return mapThinkingLevel(level) as SimpleThinkingLevel;
}

function resolveSessionTranscriptPath(params: {
  sessionId: string;
  sessionEntry?: SessionEntry;
  sessionKey?: string;
  storePath?: string;
}): string | undefined {
  try {
    const agentId = params.sessionKey?.split(":")[1];
    const pathOpts = resolveSessionFilePathOptions({
      agentId,
      storePath: params.storePath,
    });
    return resolveSessionFilePath(params.sessionId, params.sessionEntry, pathOpts);
  } catch (error) {
    diag.debug(`resolveSessionTranscriptPath failed: sessionId=${params.sessionId} err=${String(error)}`);
    return undefined;
  }
}

async function resolveRuntimeModel(params: {
  cfg: PlayerOneConfig;
  provider: string;
  model: string;
  agentDir: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  poolId?: string;
  /** The account the chat's route names beside the model. */
  routeProfileId?: string;
}): Promise<{
  model: Model<Api>;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
}> {
  await ensurePlayerOneModelsJson(params.cfg, params.agentDir);
  const authStorage = discoverAuthStorage(params.agentDir);
  const modelRegistry = await discoverModels(authStorage, params.agentDir);
  const parsedModelInput = parsePinnedModelOverride(params.model);
  const cleanModelId = parsedModelInput.model || params.model;
  const model = resolveModelWithRegistry({
    provider: params.provider,
    modelId: cleanModelId,
    modelRegistry,
    cfg: params.cfg,
  });
  if (!model) {
    throw new Error(`Unknown model: ${params.provider}/${cleanModelId}`);
  }

  const authProfileId = await resolveSessionAuthProfileOverride({
    cfg: params.cfg,
    provider: params.provider,
    modelId: cleanModelId,
    agentDir: params.agentDir,
    sessionEntry: params.sessionEntry,
    sessionStore: params.sessionStore,
    sessionKey: params.sessionKey,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.routeProfileId ? { routeProfileId: params.routeProfileId } : {}),
  });
  return {
    model,
    authProfileId,
    authProfileIdSource: params.sessionEntry?.authProfileOverrideSource,
  };
}

type RunBtwSideQuestionParams = {
  cfg: PlayerOneConfig;
  agentDir: string;
  provider: string;
  model: string;
  /** Optional hard payer-affinity allowlist for the side question. */
  allowedProfileIds?: readonly string[];
  /** Optional active Account Pool ID fencing route and credential resolution. */
  poolId?: string;
  /** The pool a chat on a coding harness pays from, settled once for the question (`side-question-payer.ts`). */
  harnessPool?: ResolvedPoolRef;
  /** The route the asking message was given. Without it the chat's own is read, which no channel's rule reaches. */
  route?: ResolvedRoute;
  /** Who chose the message's model. Without it the chat's own row says, which knows no thread's parent and no channel. */
  modelChoice?: RunModelChoice;
  /** The picked account the message is refused for, its chat's or a parent's (`ModelSelectionState.waitingPickAlone`). */
  waitingPickAlone?: string;
  /** The picked account that can't run, its chat's or a parent's (`ModelSelectionState.missingExtensionPin`). */
  missingExtensionPin?: ReturnType<typeof pinnedAccountMissingExtension>;
  question: string;
  sessionEntry: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  resolvedThinkLevel?: ThinkLevel;
  resolvedReasoningLevel: ReasoningLevel;
  blockReplyChunking?: BlockReplyChunking;
  resolvedBlockStreamingBreak?: "text_end" | "message_end";
  opts?: GetReplyOptions;
  isNewSession: boolean;
  /** Whether the side question sender is authenticated as the operator. */
  senderIsOwner?: boolean;
  /** Whether the side question was issued during a telephony call. */
  telephonyTurn?: boolean;
};

/** Answers a side question. In a sandboxed chat a refusal names no account, and an id in an error is its stand-in. */
export async function runBtwSideQuestion(params: RunBtwSideQuestionParams): Promise<ReplyPayload | undefined> {
  const sandboxed = sessionSandboxedOrUnknown({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    sessionId: params.sessionEntry.sessionId,
  });
  return sandboxed
    ? await runForSandboxedReader(
        () => withStandInsInErrors(() => answerSideQuestion(params), { agentDir: params.agentDir }),
        sandboxedAccountRef,
      )
    : await answerSideQuestion(params);
}

/** A side question on the chat's model; one nobody picked gives way to its provider's next model when it is refused. */
async function answerSideQuestion(params: RunBtwSideQuestionParams): Promise<ReplyPayload | undefined> {
  if (params.missingExtensionPin) {
    throw new Error(formatPinnedMissingExtensionRefusal(params.missingExtensionPin.credential));
  }
  if (params.waitingPickAlone) {
    const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
    const off = namedAccountOff({ store, profileId: params.waitingPickAlone, provider: params.provider });
    if (off) {
      throw new Error(accountOffMessage(store, off));
    }
  }
  const paid = params.poolId ? params : withHarnessPayer(await onHarnessModel(params));
  // Before anything is asked, so it is never read as the model's own refusal, which would move the question.
  const offStore = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const { poolId } = sideQuestionScope(paid).resolvedPool;
  const offFor = (ref: { provider: string; model: string }, allowedProfileIds?: readonly string[], named?: string) =>
    chatProviderOffFailure({
      cfg: params.cfg,
      store: offStore,
      provider: ref.provider,
      model: parsePinnedModelOverride(ref.model).model,
      ...(poolId ? { poolId } : {}),
      ...(allowedProfileIds ? { allowedProfileIds } : {}),
      ...(named ? { named } : {}),
    });
  const asked = parsePinnedModelOverride(paid.model).model;
  const providerOff = offFor(
    paid,
    paid.allowedProfileIds ??
      accountsPickMayAsk(params.sessionEntry, offStore, {
        provider: paid.provider,
        modelId: asked,
        ...(poolId ? { poolId } : {}),
      }),
    // The account picked for the chat answers for the chat's own model, also one kept for when it is picked.
    namedUserAccountPinOf(params.sessionEntry),
  );
  if (providerOff) {
    // As a message in the chat goes: the next model in its order. A coding session's question is refused, as it is.
    const { route } = params;
    const next =
      sideQuestionHarnessPayer(params) || !route
        ? undefined
        : [
            ...(route.primary ? [route.primary] : []),
            ...route.fallbacks.flatMap((raw) => {
              const ref = resolveModelRefFromString({ raw: parsePinnedModelOverride(raw).model, cfg: params.cfg })?.ref;
              return ref ? [ref] : [];
            }),
          ].find((ref) => !offFor(ref));
    if (!next) {
      throw providerOff;
    }
    // On a copy of the row without the pick, which is for the model passed over; the chat keeps it.
    const {
      modelOverride: _model,
      providerOverride: _provider,
      authProfileOverride: _account,
      authProfileOverrideSource: _source,
      ...sessionEntry
    } = params.sessionEntry;
    // Whole, not in blocks, so the line that says which model answered comes first.
    const reply = await askSideQuestion({
      ...paid,
      sessionEntry,
      route: next === route?.primary ? route : undefined,
      provider: next.provider,
      model: next.model,
      blockReplyChunking: undefined,
    });
    const why = providerOff.message.replace(/ Re-enable .*$/u, "");
    return reply?.text
      ? { ...reply, text: `Answered by ${next.provider}/${next.model}. ${why}\n\n${reply.text}` }
      : reply;
  }
  try {
    return await askSideQuestion(paid);
  } catch (error) {
    if (params.opts?.abortSignal?.aborted || isAbortLikeError(error)) {
      throw error;
    }
    const store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
    const entry = entryWithoutWaitingPick(params.sessionEntry, (id) => Boolean(store.profiles[id]));
    const choice: RunModelChoice =
      paid.modelChoice ??
      (entry.modelOverride?.trim() ? { pickedModel: true, pickedByAuto: autoPinOrigin(entry) } : {});
    const ref = { provider: paid.provider, model: parsePinnedModelOverride(paid.model).model };
    const scope = sideQuestionScope(paid);
    // Read before the refusal is recorded, which takes the model off the route.
    const nextModel = resolveNextRecommendedModel({
      cfg: params.cfg,
      ...ref,
      ...choice,
      sessionKey: params.sessionKey,
      agentId: scope.sessionAgentId,
      resolvedPool: scope.resolvedPool,
    });
    const refused = recordModelRefusal({ ...ref, error: error instanceof Error && error.cause ? error.cause : error });
    const next = refused ? nextModel?.() : undefined;
    if (!next) {
      throw error;
    }
    // The next model leads a route of its own now, on the account the entry names.
    return await askSideQuestion({ ...paid, route: undefined, provider: next.provider, model: next.model });
  }
}

/** In a chat on a harness, the question for the model the chat runs, which is the chat's own: no other stands in for it. */
async function onHarnessModel(params: RunBtwSideQuestionParams): Promise<RunBtwSideQuestionParams> {
  const running = await sideQuestionHarnessModel(params);
  return running && (running.provider !== params.provider || running.model !== params.model)
    ? { ...params, ...running, modelChoice: { ...params.modelChoice, pickedModel: true, pickedByAuto: undefined } }
    : params;
}

/** In a chat on a harness, the question with what pays for the chat, and no route read under another pool. */
function withHarnessPayer(params: RunBtwSideQuestionParams): RunBtwSideQuestionParams {
  const payer = sideQuestionHarnessPayer(params);
  if (!payer) {
    return params;
  }
  if (payer.accounts) {
    return { ...params, allowedProfileIds: payer.accounts };
  }
  const samePool = params.route !== undefined && resolvedPoolOfRoute(params.route).poolId === payer.pool.poolId;
  return { ...params, harnessPool: payer.pool, route: samePool ? params.route : undefined };
}

/** The agent, project and pool a side question runs in: its chat's. */
function sideQuestionScope(params: RunBtwSideQuestionParams) {
  const sessionAgentId = params.sessionKey
    ? resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg })
    : undefined;
  const sessionProjectId = params.sessionKey ? readSessionProjectId(params.sessionKey) : undefined;
  const resolvedPool = resolveActivePoolForContext({
    ...(params.harnessPool ? { resolvedPool: params.harnessPool } : {}),
    ...(params.poolId
      ? { sessionPoolId: params.poolId, sessionPoolAssignedBy: "operator" as const }
      : sessionRowPoolInput(params.sessionEntry)),
    ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
    ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
  });
  return { sessionAgentId, sessionProjectId, resolvedPool };
}

/** One question's walk over the accounts its route allows. */
type SideQuestionAttempt = {
  /** The accounts already asked. */
  tried: Set<string>;
  /** The account this attempt went out on, when the route names one. */
  account?: string;
  /** Some of the answer was read, so nobody else is asked. */
  answering?: boolean;
};

/**
 * While the chat's pools can't be read, the Default Pool only stands in for them and must not pay. As for a message in
 * the chat, an account that needs no sign-in still answers.
 */
function heldToNoSignIn(params: RunBtwSideQuestionParams): RunBtwSideQuestionParams {
  if (!sideQuestionScope(params).resolvedPool.storeUnavailableFenced) {
    return params;
  }
  const accounts = accountsWithoutSignIn({
    provider: params.provider,
    profileId: parsePinnedModelOverride(params.model).profileId ?? params.sessionEntry.authProfileOverride,
    ...(params.allowedProfileIds ? { allowedProfileIds: params.allowedProfileIds } : {}),
    store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
    cfg: params.cfg,
  });
  if (!accounts.usable) {
    throw new Error(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  }
  return { ...params, ...(accounts.allowedProfileIds ? { allowedProfileIds: accounts.allowedProfileIds } : {}) };
}

/** Asks on the account the route names, then on the pool's others while an account can't take it (a limit, a bad key). */
async function askSideQuestion(asked: RunBtwSideQuestionParams): Promise<ReplyPayload | undefined> {
  const params = heldToNoSignIn(asked);
  const tried = new Set<string>();
  let failed: unknown;
  for (;;) {
    const attempt: SideQuestionAttempt = { tried };
    try {
      return await askSideQuestionOnce(params, attempt);
    } catch (error) {
      if (params.opts?.abortSignal?.aborted || isAbortLikeError(error)) {
        throw error;
      }
      if (!attempt.account) {
        // Nobody was left to ask: what the last account answered says more.
        throw failed ?? error;
      }
      const cause = error instanceof Error && error.cause ? error.cause : error;
      const verdict = classifyProviderAccountFailure(cause);
      if (attempt.answering || tried.has(attempt.account) || !verdict.shouldRotate) {
        throw error;
      }
      if (
        staysOnItsAccount({
          store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
          profileId: attempt.account,
          provider: params.provider,
          modelId: parsePinnedModelOverride(params.model).model,
          failedWith: verdict.failoverReason,
        })
      ) {
        throw error;
      }
      tried.add(attempt.account);
      failed = error;
    }
  }
}

async function askSideQuestionOnce(
  params: RunBtwSideQuestionParams,
  attempt: SideQuestionAttempt,
): Promise<ReplyPayload | undefined> {
  const sessionId = params.sessionEntry.sessionId?.trim();
  if (!sessionId) {
    throw new Error("No active session context.");
  }

  const sessionFile = resolveSessionTranscriptPath({
    sessionId,
    sessionEntry: params.sessionEntry,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  });
  if (!sessionFile) {
    throw new Error("No active session transcript.");
  }

  refuseTranscriptLink(sessionFile);
  const sessionManager = SessionManager.open(sessionFile) as SessionManagerLike;
  const activeRunSnapshot = getActiveEmbeddedRunSnapshot(sessionId);
  let messages: Message[] = [];
  let inFlightPrompt: string | undefined;
  const entryStartedBy = typeof params.sessionEntry.startedBy === "string" ? params.sessionEntry.startedBy.trim() : "";
  const entryOrigin = params.sessionKey ? originOfSessionRow(params.sessionKey, params.sessionEntry) : undefined;
  const entryBelongsToNonOwner =
    entryStartedBy.toLowerCase().startsWith("software:") ||
    (entryOrigin !== undefined &&
      entryOrigin !== "operator" &&
      !(entryOrigin === "phone" && params.telephonyTurn === true && params.senderIsOwner === true));
  const sandboxed = sessionSandboxedOrUnknown({ cfg: params.cfg, sessionKey: params.sessionKey, sessionId });
  const nonOwnerOrSandboxedSession =
    params.senderIsOwner === false ||
    sandboxed ||
    withholdsOperatorFacts({
      sessionKey: params.sessionKey,
      senderIsOwner: params.senderIsOwner,
      telephonyTurn: params.telephonyTurn,
    }) ||
    withholdsMemoryNotes({
      sessionKey: params.sessionKey,
      senderIsOwner: params.senderIsOwner,
      telephonyTurn: params.telephonyTurn,
    }) ||
    entryBelongsToNonOwner;
  const redactRestartResumeFailures = nonOwnerOrSandboxedSession;
  const dropNonSandboxedAccountFailovers = nonOwnerOrSandboxedSession;
  const omitOutsideTurnNotices = isOutsideOwnerViewTurn({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    senderIsOwner: params.senderIsOwner,
    telephonyTurn: params.telephonyTurn,
    sandboxed,
    sessionOrigin: entryOrigin,
    startedBy: entryStartedBy,
    runId: params.opts?.runId,
  });
  if (Array.isArray(activeRunSnapshot?.messages) && activeRunSnapshot.messages.length > 0) {
    messages = toSimpleContextMessages(activeRunSnapshot.messages, params.sessionKey, {
      redactRestartResumeFailures,
      dropNonSandboxedAccountFailovers,
      omitOutsideTurnNotices,
    });
    inFlightPrompt = activeRunSnapshot.inFlightPrompt;
  } else if (activeRunSnapshot) {
    inFlightPrompt = activeRunSnapshot.inFlightPrompt;
    if (activeRunSnapshot.transcriptLeafId && sessionManager.branch) {
      try {
        sessionManager.branch(activeRunSnapshot.transcriptLeafId);
      } catch (error) {
        diag.debug(
          `btw snapshot leaf unavailable: sessionId=${sessionId} leaf=${activeRunSnapshot.transcriptLeafId} err=${String(error)}`,
        );
        sessionManager.resetLeaf?.();
      }
    } else {
      sessionManager.resetLeaf?.();
    }
  } else {
    leaveOutWhatNothingAnswered(sessionManager);
  }
  if (messages.length === 0) {
    const sessionContext = sessionManager.buildSessionContext();
    messages = toSimpleContextMessages(
      Array.isArray(sessionContext.messages) ? sessionContext.messages : [],
      params.sessionKey,
      { redactRestartResumeFailures, dropNonSandboxedAccountFailovers, omitOutsideTurnNotices },
    );
  }
  if (messages.length === 0 && !inFlightPrompt?.trim()) {
    throw new Error("No active session context.");
  }

  const { sessionAgentId, sessionProjectId, resolvedPool } = sideQuestionScope(params);
  // Named while the pools can't be read, so that the turn's refusing pool doesn't take the account that needs no sign-in.
  const activePoolId =
    resolvedPool.source === "default" && !resolvedPool.storeUnavailableFenced ? undefined : resolvedPool.poolId;

  const btwAuthStore = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  const hasBtwProfile = (id: string) => Boolean(btwAuthStore.profiles[id]);
  // A pick whose account may be deleted in its router is left out, as for a message in the chat.
  const sessionEntry = entryWithoutWaitingPick(params.sessionEntry, hasBtwProfile);
  const explicitBtwProfileId = parsePinnedModelOverride(params.model).profileId;
  const explicitBtwRemoved =
    explicitBtwProfileId && !hasBtwProfile(explicitBtwProfileId)
      ? removedDirectAccountRecordIfSingleStore(explicitBtwProfileId, hasBtwProfile)
      : undefined;
  const sessionBtwRemoved = explicitBtwRemoved
    ? { profileId: explicitBtwProfileId!, record: explicitBtwRemoved }
    : removedDirectSessionPin(sessionEntry, hasBtwProfile);
  if (sessionBtwRemoved) {
    throw new Error(formatRemovedPinnedAccountRefusal(sessionBtwRemoved.record));
  }
  const explicitBtwProfile = explicitBtwProfileId ? btwAuthStore.profiles[explicitBtwProfileId] : undefined;
  const sessionBtwMissingExt =
    explicitBtwProfile && !mayCredentialExtensionServe(explicitBtwProfile)
      ? { profileId: explicitBtwProfileId!, credential: explicitBtwProfile } // secret-scan-ok: stored profile lookup
      : pinnedAccountMissingExtension(
          withoutAgentNamedAccount(sessionEntry, () => btwAuthStore, {
            cfg: params.cfg,
            modelId: parsePinnedModelOverride(params.model).model,
            poolId: activePoolId,
          }),
          btwAuthStore,
        );
  if (sessionBtwMissingExt) {
    throw new Error(formatPinnedMissingExtensionRefusal(sessionBtwMissingExt.credential));
  }

  /** The chat's route, when it names an account beside the question's model. Not for a chat with a model of its own. */
  const namingRoute = (() => {
    if (sessionEntry.modelOverride?.trim()) {
      return undefined;
    }
    const route =
      params.route ??
      resolveRoute({
        cfg: params.cfg,
        context: {
          ...(params.sessionKey ? { sessionId: params.sessionKey } : {}),
          ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
          ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
          ...params.modelChoice?.routedAs,
          resolvedPool: {
            poolId: resolvedPool.poolId,
            source: resolvedPool.source,
            ...(resolvedPool.storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
          },
        },
      });
    const asked = parsePinnedModelOverride(params.model).model || params.model;
    return route.source !== "none" &&
      route.primaryProfileId &&
      route.primary.provider === params.provider &&
      route.primary.model === asked
      ? route
      : undefined;
  })();

  // A side question settles its account on a copy of the row, by the same rule as a turn, and saves nothing: the
  // chat keeps the account it has. What follows reads the copy, so an account that can't serve isn't used here either.
  // A waiting pick is still on it while the account is chosen, so that the same one pays as for a message.
  const questionEntry: SessionEntry = { ...params.sessionEntry };
  // Asked before the pick is left out: with no account on for Chat to answer in its place, the question is refused.
  const askedModelId = parsePinnedModelOverride(params.model).model;
  const pickFor = {
    provider: params.provider,
    modelId: askedModelId,
    ...(activePoolId ? { poolId: activePoolId } : {}),
  };
  const pickAlone = explicitBtwProfileId
    ? undefined
    : pickedAccountOffAlone(
        withoutAgentNamedAccount(questionEntry, () => btwAuthStore, { cfg: params.cfg, ...pickFor }),
        btwAuthStore,
        { cfg: params.cfg, ...pickFor },
      );
  // A harness's own list of accounts pays for its chat, whatever a pick outside the list offers.
  const paysElsewhere = pickAlone && params.allowedProfileIds?.length && !params.allowedProfileIds.includes(pickAlone);
  const pickOff =
    pickAlone && !paysElsewhere
      ? namedAccountOff({ store: btwAuthStore, profileId: pickAlone, ...pickFor })
      : undefined;
  if (pickOff?.code === "model_not_offered") {
    throw new FailoverError(accountOffMessage(btwAuthStore, pickOff), {
      reason: "no_usable_account",
      code: pickOff.code,
      provider: params.provider,
      model: askedModelId,
      profileId: pickOff.profileId,
    });
  }
  leaveOutUnservingPick(questionEntry, {
    cfg: params.cfg,
    store: btwAuthStore,
    provider: params.provider,
    modelId: askedModelId,
    ...(activePoolId ? { poolId: activePoolId } : {}),
    ...(resolvedPool.storeUnavailableFenced ? { poolStoreUnreadable: true } : {}),
  });
  if (questionEntry.authProfileOverride && switchedOffRouterOf(btwAuthStore, questionEntry.authProfileOverride)) {
    // As for a message: another account that is on for Chat answers, and the chat keeps its pick.
    delete questionEntry.authProfileOverride;
    delete questionEntry.authProfileOverrideSource;
    delete questionEntry.authProfileOverrideCompactionCount;
  }
  const { model, authProfileId } = await resolveRuntimeModel({
    cfg: params.cfg,
    provider: params.provider,
    model: params.model,
    agentDir: params.agentDir,
    sessionEntry: questionEntry,
    ...(params.sessionStore && params.sessionKey
      ? { sessionStore: { [params.sessionKey]: questionEntry }, sessionKey: params.sessionKey }
      : {}),
    ...(activePoolId ? { poolId: activePoolId } : {}),
    ...(namingRoute?.primaryProfileId ? { routeProfileId: namingRoute.primaryProfileId } : {}),
  });
  // A waiting pick comes back only when no account that is on for Chat may answer in its place.
  const waitingAlone =
    authProfileId &&
    !hasBtwProfile(authProfileId) &&
    pickedAccountOffAlone(questionEntry, btwAuthStore, {
      cfg: params.cfg,
      provider: model.provider,
      modelId: model.id,
      ...(activePoolId ? { poolId: activePoolId } : {}),
    }) === authProfileId
      ? namedAccountOff({ store: btwAuthStore, profileId: authProfileId, provider: model.provider })
      : undefined;
  if (waitingAlone) {
    throw new Error(accountOffMessage(btwAuthStore, waitingAlone));
  }
  const settledEntry = entryWithoutWaitingPick(questionEntry, hasBtwProfile);
  const onPickedAccount =
    authProfileId !== undefined &&
    authProfileId === settledEntry.authProfileOverride?.trim() &&
    sessionAccountSource(settledEntry) === "user";
  // The accounts to ask, as for a message in the chat: its own account first, then the ones the route names.
  const mayAskInOrder =
    namingRoute && !onPickedAccount
      ? routeAccounts({
          cfg: params.cfg,
          store: btwAuthStore,
          route: namingRoute,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(authProfileId ? { own: authProfileId } : {}),
        })?.order.filter((id) => !attempt.tried.has(id))
      : undefined;
  // Where the provider allows no move between accounts, the first of them is the only one.
  const routeOrder =
    mayAskInOrder &&
    staysOnItsAccount({
      store: btwAuthStore,
      profileId: mayAskInOrder[0],
      provider: model.provider,
      modelId: model.id,
    })
      ? mayAskInOrder.slice(0, 1)
      : mayAskInOrder;
  if (routeOrder?.length === 0) {
    throw new Error("Every account this question may use was asked.");
  }
  const toHold = pickedAccountToHold(settledEntry, btwAuthStore, model.provider, activePoolId, {
    cfg: params.cfg,
    modelId: model.id,
  });
  const held =
    toHold && params.allowedProfileIds?.length && !params.allowedProfileIds.includes(toHold) ? undefined : toHold;
  const allowedProfiles = (() => {
    if (held) {
      return [held];
    }
    if (params.allowedProfileIds && params.allowedProfileIds.length > 0) {
      return params.allowedProfileIds;
    }
    const pinnedProfileId =
      parsePinnedModelOverride(params.model).profileId ??
      resolveStoredSessionPinProfileId({
        modelOverride: settledEntry.modelOverride,
        authProfileOverride: settledEntry.authProfileOverride,
        authProfileOverrideSource: settledEntry.authProfileOverrideSource,
        store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
      });
    if (!pinnedProfileId) {
      return routeOrder;
    }
    try {
      return resolvePayerAffinityProfiles({
        store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
        profileId: pinnedProfileId,
        provider: model.provider,
        modelId: model.id,
        ...(activePoolId ? { poolId: activePoolId } : {}),
        includeSameConnectionSiblings: true,
      });
    } catch {
      return [pinnedProfileId];
    }
  })();
  const onRouteAccounts = routeOrder !== undefined && allowedProfiles === routeOrder;
  const scopedAuthProfileId =
    held ??
    (authProfileId && (!allowedProfiles || allowedProfiles.includes(authProfileId)) ? authProfileId : undefined);
  // While its router rests the account Arc placed the chat on, another one the chat may use answers, chosen as for a
  // message: none that refused the model, and the placer again when the chosen one gives no key. The chat keeps its own.
  const standInKey = async () => {
    const { cfg, agentDir } = params;
    const { provider, id: modelId } = model;
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const pool = activePoolId ? { poolId: activePoolId } : {};
    const from = { cfg, agentDir, store, provider, modelId, ...pool };
    const exclude = new Set(profilesRefusingModel({ provider, modelId, profileIds: Object.keys(store.profiles) }));
    for (;;) {
      const { profileId, allInCooldown } = selectAuthProfile({
        ...from,
        preferredProfile: scopedAuthProfileId,
        exclude,
        routableFor: "chat",
        isPastPlanStop: planOwnStopMatcher(from),
        chooseMove: (among) => placeMovingSession({ ...from, among }),
      });
      if (!profileId || allInCooldown || profileId === scopedAuthProfileId) {
        return undefined;
      }
      try {
        const only = { profileId, allowedProfiles: [profileId] };
        return await getApiKeyForModel({ ...from, ...only, model, routableFor: "chat" });
      } catch (error) {
        diag.debug(`btw stand-in account gave no key: ${profileId} err=${String(error)}`);
        exclude.add(profileId);
      }
    }
  };
  const rests =
    !allowedProfiles &&
    sessionAccountSource(settledEntry) === "auto" &&
    isAccountResting(scopedAuthProfileId ?? "", model.id) &&
    !staysOnItsAccount({
      store: btwAuthStore,
      profileId: scopedAuthProfileId,
      provider: model.provider,
      modelId: model.id,
    });
  const standIn = rests ? await standInKey() : undefined;
  const apiKeyInfo =
    standIn ??
    (await getApiKeyForModel({
      model,
      cfg: params.cfg,
      ...(activePoolId ? { poolId: activePoolId } : {}),
      ...(allowedProfiles !== undefined ? { allowedProfiles } : {}),
      ...(onRouteAccounts
        ? // In that order. Never as `profileId`, which would count as a hand pick and let in an account kept for those.
          { preferredProfile: allowedProfiles?.[0], allowedInOrder: true }
        : scopedAuthProfileId && (!allowedProfiles || allowedProfiles.length <= 1)
          ? { profileId: scopedAuthProfileId }
          : scopedAuthProfileId
            ? { preferredProfile: scopedAuthProfileId }
            : {}),
      agentDir: params.agentDir,
      routableFor: "chat",
    }));
  const apiKey = requireApiKeyUnlessAwsSdk(apiKeyInfo, model.provider); // secret-scan-ok: resolved credential, no literal
  if (onRouteAccounts) {
    attempt.account = apiKeyInfo.profileId;
  }
  const accountFailureReporter = createDirectProviderAccountFailureReporter({
    provider: model.provider,
    profileId: apiKeyInfo.profileId,
    modelId: model.id,
    cfg: params.cfg,
    agentDir: params.agentDir,
  });

  const chunker =
    params.opts?.onBlockReply && params.blockReplyChunking
      ? new EmbeddedBlockChunker(params.blockReplyChunking)
      : undefined;
  let emittedBlocks = 0;
  let blockEmitChain: Promise<void> = Promise.resolve();
  let answerText = "";
  let reasoningText = "";
  let assistantStarted = false;
  let sawTextEvent = false;

  const emitBlockChunk = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !params.opts?.onBlockReply) {
      return;
    }
    emittedBlocks += 1;
    blockEmitChain = blockEmitChain.then(async () => {
      await params.opts?.onBlockReply?.({
        text,
        btw: { question: params.question },
      });
    });
    await blockEmitChain;
  };

  // The row's request shape (simple-completion-transport.ts), as a chat turn
  // has it, on every provider: pi-ai alone sends an adaptive Claude row a
  // thinking budget, or `disabled` with no level, which a row that cannot
  // switch thinking off refuses. On Bedrock it is also the region pin.
  const sendModel = prepareModelForSimpleCompletion({
    model,
    cfg: params.cfg,
    ...(params.resolvedThinkLevel ? { thinking: params.resolvedThinkLevel } : {}),
  });
  let finalEvent:
    | Extract<AssistantMessageEvent, { type: "done" }>
    | Extract<AssistantMessageEvent, { type: "error" }>
    | undefined;

  try {
    const stream = streamSimple(
      sendModel,
      {
        systemPrompt: buildBtwSystemPrompt(),
        messages: [
          ...messages,
          {
            role: "user",
            content: [
              {
                type: "text",
                text: buildBtwQuestionPrompt(params.question, inFlightPrompt),
              },
            ],
            timestamp: Date.now(),
          },
        ],
      },
      withStreamAuthProfileId(
        {
          apiKey,
          reasoning: resolveSimpleThinkingLevel(params.resolvedThinkLevel),
          signal: params.opts?.abortSignal,
        },
        apiKeyInfo.profileId ?? authProfileId,
      ),
    );

    for await (const event of stream) {
      finalEvent = event.type === "done" || event.type === "error" ? event : finalEvent;

      if (!assistantStarted && (event.type === "text_start" || event.type === "start")) {
        assistantStarted = true;
        await params.opts?.onAssistantMessageStart?.();
      }

      if (event.type === "text_delta") {
        sawTextEvent = true;
        attempt.answering = true;
        answerText += event.delta;
        chunker?.append(event.delta);
        if (chunker && params.resolvedBlockStreamingBreak === "text_end") {
          chunker.drain({ force: false, emit: (chunk) => void emitBlockChunk(chunk) });
        }
        continue;
      }

      if (event.type === "text_end" && chunker && params.resolvedBlockStreamingBreak === "text_end") {
        chunker.drain({ force: true, emit: (chunk) => void emitBlockChunk(chunk) });
        continue;
      }

      if (event.type === "thinking_delta") {
        reasoningText += event.delta;
        attempt.answering = true;
        if (params.resolvedReasoningLevel !== "off") {
          await params.opts?.onReasoningStream?.({ text: reasoningText, isReasoning: true });
        }
        continue;
      }

      if (event.type === "thinking_end" && params.resolvedReasoningLevel !== "off") {
        await params.opts?.onReasoningEnd?.();
      }
    }
  } catch (err) {
    if (!params.opts?.abortSignal?.aborted && !isAbortLikeError(err)) {
      await accountFailureReporter?.report(err);
    }
    throw err;
  }

  if (chunker && params.resolvedBlockStreamingBreak !== "text_end" && chunker.hasBuffered()) {
    chunker.drain({ force: true, emit: (chunk) => void emitBlockChunk(chunk) });
  }
  await blockEmitChain;

  if (finalEvent?.type === "error") {
    const message = collectTextContent(finalEvent.error.content);
    const isAborted =
      params.opts?.abortSignal?.aborted || finalEvent.reason === "aborted" || finalEvent.error.stopReason === "aborted";
    const cause = toDirectProviderError(finalEvent.error, message || "BTW failed.");
    if (!isAborted) {
      await accountFailureReporter?.report(cause);
    }
    throw new Error(message || finalEvent.error.errorMessage || "BTW failed.", { cause });
  }

  const finalMessage = finalEvent?.type === "done" ? finalEvent.message : undefined;
  if (finalMessage) {
    if (!sawTextEvent) {
      answerText = collectTextContent(finalMessage.content);
    }
    if (!reasoningText) {
      reasoningText = collectThinkingContent(finalMessage.content);
    }
  }

  const answer = answerText.trim();
  if (!answer) {
    throw new Error("No BTW response generated.");
  }

  if (emittedBlocks > 0) {
    return undefined;
  }

  return { text: answer };
}
