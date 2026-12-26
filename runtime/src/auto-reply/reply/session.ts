import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { clearBootstrapSnapshotOnSessionRollover } from "../../agents/bootstrap-cache.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { fastModeAfterReset } from "../../config/sessions/chat-fast-mode.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { mergeSessionEntryPreservingLoadState } from "../../config/sessions/merge-load-state.js";
import { deriveSessionMetaPatch } from "../../config/sessions/metadata.js";
import { resolveSessionFilePath, resolveSessionTranscriptPath, resolveStorePath } from "../../config/sessions/paths.js";
import {
  evaluateSessionFreshness,
  resolveChannelResetConfig,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resolveThreadFlag,
} from "../../config/sessions/reset.js";
import { resolveAndPersistSessionFile } from "../../config/sessions/session-file.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import {
  countSessionEntriesNewerThan,
  getActiveSessionMaintenanceWarning,
  resolveMaintenanceConfig,
} from "../../config/sessions/store.js";
import {
  copySessionTokenUsage,
  createConservativeSessionTokenUsage,
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  hasKnownSessionProjectedInputTokens,
  resetSessionConversationAccounting,
  resolveSessionProjectedInputTokens,
  type GroupKeyResolution,
  type SessionEntry,
  type SessionScope,
} from "../../config/sessions/types.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { forgetSessionStickyAccounts } from "../../gateway/harness-pool/session-pin.js";
import { recordChatGeneration } from "../../gateway/server-methods/chat-generation.js";
import { archiveSessionTranscripts } from "../../gateway/session-archive.fs.js";
import { deliverSessionMaintenanceWarning } from "../../infra/session-maintenance-warning.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { hasPlayerOneSessionVersion } from "../../sessions/legacy-session-version.js";
import { normalizeSessionDeliveryFields } from "../../utils/delivery-context.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import { stripStructuralPrefixes } from "./mentions.js";
import { withSessionBindingQueue } from "./session-binding-queue.js";
import { maybeRetireLegacyMainDeliveryRoute, resolveLastChannelRaw, resolveLastToRaw } from "./session-delivery.js";
import { forkSessionFromParent, resolveParentForkMaxTokens } from "./session-fork.js";
import { buildSessionEndHookPayload, buildSessionStartHookPayload } from "./session-hooks.js";

const log = createSubsystemLogger("session-init");

function resolveParentForkTokenUsage(params: {
  parentEntry: SessionEntry;
  agentId: string;
  sessionsDir: string;
}): Partial<SessionEntry> {
  if (hasKnownSessionProjectedInputTokens(params.parentEntry)) {
    return copySessionTokenUsage(params.parentEntry);
  }
  let transcriptBytes = Number.MAX_SAFE_INTEGER;
  try {
    const parentFile = resolveSessionFilePath(params.parentEntry.sessionId, params.parentEntry, {
      agentId: params.agentId,
      sessionsDir: params.sessionsDir,
    });
    transcriptBytes = fs.statSync(parentFile).size;
  } catch {
    // An unknown transcript without a readable size must fail the fork cap.
  }
  return createConservativeSessionTokenUsage(params.parentEntry, transcriptBytes);
}

export type SessionInitResult = {
  sessionCtx: TemplateContext;
  sessionEntry: SessionEntry;
  previousSessionEntry?: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  sessionId: string;
  isNewSession: boolean;
  systemSent: boolean;
  abortedLastRun: boolean;
  storePath: string;
  sessionScope: SessionScope;
  groupResolution?: GroupKeyResolution;
  isGroup: boolean;
  triggerBodyNormalized: string;
};

/**
 * The chat this message's session state belongs to.
 *
 * One owner for the question, because two places ask it: the binding queue,
 * which must know the chat BEFORE the init runs, and the init itself. Every
 * input is settled at the top of the init and none of it is mutated on the way
 * to `resolveSessionKey`, so asking early gives the same answer.
 */
/** The session a message belongs to, as `initSessionState` resolves it, for a step that runs before it. */
export function resolveSessionStateKey(params: { ctx: MsgContext; cfg: PlayerOneConfig }): string {
  const { ctx, cfg } = params;
  const targetSessionKey = ctx.CommandSource === "native" ? ctx.CommandTargetSessionKey?.trim() : undefined;
  const sessionCtxForState =
    targetSessionKey && targetSessionKey !== ctx.SessionKey ? { ...ctx, SessionKey: targetSessionKey } : ctx;
  const sessionCfg = cfg.session;
  return resolveSessionKey(
    sessionCfg?.scope ?? "per-sender",
    sessionCtxForState,
    normalizeMainKey(sessionCfg?.mainKey),
  );
}

/**
 * Resolve and persist this message's session state.
 *
 * Serialised per chat: a message that arrives while the chat is still opening
 * waits for the generation the first one binds instead of minting a rival and
 * being refused `session generation changed before transcript binding`. See
 * session-binding-queue.ts for the probe finding that recipe came from.
 */
export async function initSessionState(params: {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  commandAuthorized: boolean;
}): Promise<SessionInitResult> {
  return await withSessionBindingQueue(resolveSessionStateKey(params), async () => await initSessionStateInner(params));
}

async function initSessionStateInner(params: {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  commandAuthorized: boolean;
}): Promise<SessionInitResult> {
  const { ctx, cfg } = params;
  // Native slash commands (Telegram/Discord/Slack) are delivered on a separate
  // "slash session" key, but should mutate the target chat session.
  const targetSessionKey = ctx.CommandSource === "native" ? ctx.CommandTargetSessionKey?.trim() : undefined;
  const sessionCtxForState =
    targetSessionKey && targetSessionKey !== ctx.SessionKey ? { ...ctx, SessionKey: targetSessionKey } : ctx;
  const sessionCfg = cfg.session;
  const mainKey = normalizeMainKey(sessionCfg?.mainKey);
  const agentId = resolveSessionAgentId({
    sessionKey: sessionCtxForState.SessionKey,
    config: cfg,
  });
  const groupResolution = resolveGroupSessionKey(sessionCtxForState) ?? undefined;
  const parentForkMaxTokens = resolveParentForkMaxTokens(cfg);
  const sessionScope = sessionCfg?.scope ?? "per-sender";
  const storePath = resolveStorePath(sessionCfg?.store, { agentId });
  let sessionKey: string | undefined;
  let sessionEntry: SessionEntry;

  let sessionId: string | undefined;
  let isNewSession = false;
  let systemSent = false;
  let abortedLastRun = false;

  let persistedThinking: string | undefined;
  let persistedVerbose: string | undefined;
  let persistedReasoning: string | undefined;
  let persistedTtsAuto: TtsAutoMode | undefined;
  let persistedModelOverride: string | undefined;
  let persistedProviderOverride: string | undefined;
  let persistedAuthProfileOverride: string | undefined;
  let persistedAuthProfileOverrideSource: SessionEntry["authProfileOverrideSource"];
  let persistedAuthProfileOverrideCompactionCount: number | undefined;
  let persistedLabel: string | undefined;

  const normalizedChatType = normalizeChatType(ctx.ChatType);
  const isGroup = normalizedChatType != null && normalizedChatType !== "direct" ? true : Boolean(groupResolution);
  // Prefer CommandBody/RawBody (clean message) for command detection; fall back
  // to Body which may contain structural context (history, sender labels).
  const commandSource = ctx.BodyForCommands ?? ctx.CommandBody ?? ctx.RawBody ?? ctx.Body ?? "";
  // IMPORTANT: do NOT lowercase the entire command body.
  // Users often pass case-sensitive arguments (e.g. filesystem paths on Linux).
  // Command parsing downstream lowercases only the command token for matching.
  const triggerBodyNormalized = stripStructuralPrefixes(commandSource).trim();
  // No message text resets a chat: `/new` and `/reset` are words to the model
  // (operator ruling, 2026-09-24). A chat is reset through `sessions.reset`.

  sessionKey = resolveSessionStateKey({ ctx, cfg });
  // Point-read the current session entry (O(1)) and thread it as a MINIMAL
  // one-entry store -- this replaces the per-message whole-store read. Every
  // downstream consumer reads sessionStore[sessionKey]; the few other-session
  // lookups (parent fork below, legacy-main retire, bound-ACP hooks) are explicit
  // point queries, so the map never materialises all of an agent's sessions.
  const currentEntry = SessionStore.get(storePath, sessionKey);
  const sessionStore: Record<string, SessionEntry> = currentEntry ? { [sessionKey]: currentEntry } : {};
  const retiredLegacyMainDelivery = maybeRetireLegacyMainDeliveryRoute({
    sessionKey,
    storePath,
    agentId,
    mainKey,
    isGroup,
    ctx,
  });
  if (retiredLegacyMainDelivery) {
    sessionStore[retiredLegacyMainDelivery.key] = retiredLegacyMainDelivery.entry;
  }
  const entry = sessionStore[sessionKey];
  const now = Date.now();
  const isThread = resolveThreadFlag({
    sessionKey,
    messageThreadId: ctx.MessageThreadId,
    threadLabel: ctx.ThreadLabel,
    threadStarterBody: ctx.ThreadStarterBody,
    parentSessionKey: ctx.ParentSessionKey,
  });
  const resetType = resolveSessionResetType({ sessionKey, isGroup, isThread });
  const channelReset = resolveChannelResetConfig({
    sessionCfg,
    channel: groupResolution?.channel ?? (ctx.OriginatingChannel as string | undefined) ?? ctx.Surface ?? ctx.Provider,
  });
  const resetPolicy = resolveSessionResetPolicy({
    sessionCfg,
    resetType,
    resetOverride: channelReset,
  });
  const freshEntry = entry
    ? evaluateSessionFreshness({ updatedAt: entry.updatedAt, now, policy: resetPolicy }).fresh
    : false;
  // [patch] Hardening: a session that already holds real conversation content is
  // never rotated (archived + fresh sessionId) here. It is reset only by an
  // explicit `sessions.reset`, never by message text (there is no `/new` or
  // `/reset`, operator ruling 2026-09-24). A staleness/idle/daily policy never
  // silently wipes a real chat -- it may only rotate an empty/stub session. This
  // makes "start a new chat" an explicit action and stops any accidental reset
  // path (a misconfigured reset policy, a model_change-rooted transcript, future
  // regressions) from blanking a persistent webchat/UI conversation. Content is
  // inferred from the complete recorded context projection, which stays 0 for
  // a fresh session or a directive-only stub. See plugin/patches/no-daily-session-reset.md.
  const entryHasContent = !!entry && resolveSessionProjectedInputTokens(entry) > 0;
  const keepStaleContentSession = !freshEntry && entryHasContent;
  if (keepStaleContentSession) {
    log.warn(
      `session: keeping stale session with content rather than staleness-rotating it ` +
        `(sessionKey=${sessionKey}); only sessions.reset rotates a chat that has content.`,
    );
  }
  // Capture the current session entry before a rotation so its transcript can be
  // archived afterward. Only when we are actually rotating: a staleness rotation
  // of an empty/stub session (content sessions are kept).
  const previousSessionEntry = !freshEntry && !keepStaleContentSession && entry ? { ...entry } : undefined;
  clearBootstrapSnapshotOnSessionRollover({
    sessionKey,
    previousSessionId: previousSessionEntry?.sessionId,
  });

  if (freshEntry || keepStaleContentSession) {
    sessionId = entry.sessionId;
    systemSent = entry.systemSent ?? false;
    abortedLastRun = entry.abortedLastRun ?? false;
    persistedThinking = entry.thinkingLevel;
    persistedVerbose = entry.verboseLevel;
    persistedReasoning = entry.reasoningLevel;
    persistedTtsAuto = entry.ttsAuto;
    persistedModelOverride = entry.modelOverride;
    persistedProviderOverride = entry.providerOverride;
    persistedAuthProfileOverride = entry.authProfileOverride;
    persistedAuthProfileOverrideSource = entry.authProfileOverrideSource;
    persistedAuthProfileOverrideCompactionCount = entry.authProfileOverrideCompactionCount;
    persistedLabel = entry.label;
  } else {
    sessionId = crypto.randomUUID();
    isNewSession = true;
    systemSent = false;
    abortedLastRun = false;
  }

  const baseEntry = !isNewSession && freshEntry ? entry : undefined;
  // Track the originating channel/to for announce routing (subagent announce-back).
  const originatingChannelRaw = ctx.OriginatingChannel as string | undefined;
  const lastChannelRaw = resolveLastChannelRaw({
    originatingChannelRaw,
    persistedLastChannel: baseEntry?.lastChannel,
    sessionKey,
  });
  const lastToRaw = resolveLastToRaw({
    originatingChannelRaw,
    originatingToRaw: ctx.OriginatingTo,
    toRaw: ctx.To,
    persistedLastTo: baseEntry?.lastTo,
    persistedLastChannel: baseEntry?.lastChannel,
    sessionKey,
  });
  const lastAccountIdRaw = ctx.AccountId || baseEntry?.lastAccountId;
  // Only fall back to persisted threadId for thread sessions.  Non-thread
  // sessions (e.g. DM without topics) must not inherit a stale threadId from a
  // previous interaction that happened inside a topic/thread.
  const lastThreadIdRaw = ctx.MessageThreadId || (isThread ? baseEntry?.lastThreadId : undefined);
  const deliveryFields = normalizeSessionDeliveryFields({
    deliveryContext: {
      channel: lastChannelRaw,
      to: lastToRaw,
      accountId: lastAccountIdRaw,
      threadId: lastThreadIdRaw,
    },
  });
  const lastChannel = deliveryFields.lastChannel ?? lastChannelRaw;
  const lastTo = deliveryFields.lastTo ?? lastToRaw;
  const lastAccountId = deliveryFields.lastAccountId ?? lastAccountIdRaw;
  const lastThreadId = deliveryFields.lastThreadId ?? lastThreadIdRaw;
  sessionEntry = {
    ...baseEntry,
    ...(entry?.messageOrigin !== undefined ? { messageOrigin: entry.messageOrigin } : {}),
    ...(entry?.startedBy !== undefined ? { startedBy: entry.startedBy } : {}),
    sessionId,
    startRefused: undefined,
    // A legacy chat starting a turn is upgraded to the current version with this
    // turn's own write; a versioned one keeps its version
    // (sessions/legacy-session-version.ts).
    playerOneSessionVersion:
      isNewSession || !hasPlayerOneSessionVersion(baseEntry)
        ? CURRENT_PLAYER_ONE_SESSION_VERSION
        : baseEntry?.playerOneSessionVersion,
    updatedAt: Date.now(),
    systemSent,
    abortedLastRun,
    // Persist previously stored thinking/verbose levels when present.
    thinkingLevel: persistedThinking ?? baseEntry?.thinkingLevel,
    verboseLevel: persistedVerbose ?? baseEntry?.verboseLevel,
    reasoningLevel: persistedReasoning ?? baseEntry?.reasoningLevel,
    ttsAuto: persistedTtsAuto ?? baseEntry?.ttsAuto,
    responseUsage: baseEntry?.responseUsage,
    modelOverride: persistedModelOverride ?? baseEntry?.modelOverride,
    providerOverride: persistedProviderOverride ?? baseEntry?.providerOverride,
    authProfileOverride: persistedAuthProfileOverride ?? baseEntry?.authProfileOverride,
    authProfileOverrideSource: persistedAuthProfileOverrideSource ?? baseEntry?.authProfileOverrideSource,
    authProfileOverrideCompactionCount:
      persistedAuthProfileOverrideCompactionCount ?? baseEntry?.authProfileOverrideCompactionCount,
    label: persistedLabel ?? baseEntry?.label,
    sendPolicy: baseEntry?.sendPolicy,
    queueMode: baseEntry?.queueMode,
    queueDebounceMs: baseEntry?.queueDebounceMs,
    queueCap: baseEntry?.queueCap,
    queueDrop: baseEntry?.queueDrop,
    displayName: baseEntry?.displayName,
    chatType: baseEntry?.chatType,
    channel: baseEntry?.channel,
    groupId: baseEntry?.groupId,
    subject: baseEntry?.subject,
    groupChannel: baseEntry?.groupChannel,
    space: baseEntry?.space,
    deliveryContext: deliveryFields.deliveryContext,
    // Track originating channel for subagent announce routing.
    lastChannel,
    lastTo,
    lastAccountId,
    lastThreadId,
  };
  const metaPatch = deriveSessionMetaPatch({
    ctx: sessionCtxForState,
    sessionKey,
    existing: sessionEntry,
    groupResolution,
  });
  if (metaPatch) {
    sessionEntry = { ...sessionEntry, ...metaPatch };
  }
  if (!sessionEntry.chatType) {
    sessionEntry.chatType = "direct";
  }
  const threadLabel = ctx.ThreadLabel?.trim();
  if (threadLabel) {
    sessionEntry.displayName = threadLabel;
  }
  const parentSessionKey = ctx.ParentSessionKey?.trim();
  const alreadyForked = sessionEntry.forkedFromParent === true;
  let forkedParentTokenUsage: Partial<SessionEntry> | undefined;
  // Point-read the parent (a different session this turn does not mutate) rather
  // than indexing the whole map.
  const parentEntry =
    parentSessionKey && parentSessionKey !== sessionKey && !alreadyForked
      ? SessionStore.get(storePath, parentSessionKey)
      : undefined;
  if (parentEntry) {
    const parentTokenUsage = resolveParentForkTokenUsage({
      parentEntry,
      agentId,
      sessionsDir: path.dirname(storePath),
    });
    const parentTokens = resolveSessionProjectedInputTokens({
      ...parentEntry,
      ...parentTokenUsage,
    });
    if (parentForkMaxTokens > 0 && parentTokens > parentForkMaxTokens) {
      // Parent context is too large — forking would create a thread session
      // that immediately overflows the model's context window. Start fresh
      // instead and mark as forked to prevent re-attempts. See #26905.
      log.warn(
        `skipping parent fork (parent too large): parentKey=${parentSessionKey} → sessionKey=${sessionKey} ` +
          `parentTokens=${parentTokens} maxTokens=${parentForkMaxTokens}`,
      );
      sessionEntry.forkedFromParent = true;
    } else {
      log.warn(
        `forking from parent session: parentKey=${parentSessionKey} → sessionKey=${sessionKey} ` +
          `parentTokens=${parentTokens}`,
      );
      const forked = await forkSessionFromParent({
        parentEntry,
        agentId,
        sessionsDir: path.dirname(storePath),
      });
      if (forked) {
        sessionId = forked.sessionId;
        sessionEntry.sessionId = forked.sessionId;
        sessionEntry.sessionFile = forked.sessionFile;
        // A fork keeps the source generation's usage capability. In
        // particular, copying a legacy transcript must not make its historical
        // provider usage appear newly supported.
        sessionEntry.playerOneSessionVersion = parentEntry.playerOneSessionVersion;
        sessionEntry.forkedFromParent = true;
        forkedParentTokenUsage = parentTokenUsage;
        log.warn(`forked session created: file=${forked.sessionFile}`);
      }
    }
  }
  const fallbackSessionFile = !sessionEntry.sessionFile
    ? resolveSessionTranscriptPath(sessionEntry.sessionId, agentId, ctx.MessageThreadId)
    : undefined;
  if (isNewSession || forkedParentTokenUsage) {
    sessionEntry = {
      ...resetSessionConversationAccounting(sessionEntry),
      // Read from the stored row, since this copy can start empty and is merged over that row when it is saved. A thread
      // that takes over its parent's conversation is no reset and keeps its own switch.
      ...(isNewSession
        ? fastModeAfterReset(entry)
        : { fastMode: entry?.fastMode, fastModeCostShown: entry?.fastModeCostShown, fastModeFor: entry?.fastModeFor }),
    };
    if (forkedParentTokenUsage) {
      sessionEntry = { ...sessionEntry, ...forkedParentTokenUsage };
    }
  }
  const resolvedSessionFile = await resolveAndPersistSessionFile({
    sessionId: sessionEntry.sessionId,
    sessionKey,
    sessionStore,
    storePath,
    sessionEntry,
    agentId,
    sessionsDir: path.dirname(storePath),
    fallbackSessionFile,
    activeSessionKey: sessionKey,
    expectedSessionId: entry?.sessionId ?? null,
  });
  sessionEntry = resolvedSessionFile.sessionEntry;
  // Persist as O(1) point writes rather than a whole-store reconcile -- this
  // runs per message, so a dbReplaceAllEntries here would be O(total sessions).
  // Preserve plugin-owned loadedTools/loadedSkills: this snapshot is captured at
  // run start, so spreading it raw would revert a tool/skill loaded mid-run (see
  // merge-load-state.ts).
  const savedSessionEntry = await SessionStore.mutate(storePath, sessionKey, (existing) => {
    if (existing?.sessionId !== sessionEntry.sessionId) {
      throw new Error("session generation changed before session initialisation persistence");
    }
    return mergeSessionEntryPreservingLoadState(existing, sessionEntry);
  });
  sessionEntry = savedSessionEntry ?? sessionEntry;
  // Preserve per-session overrides while resetting compaction state on a new session.
  sessionStore[sessionKey] = { ...sessionStore[sessionKey], ...sessionEntry };
  if (isNewSession) {
    // TODOs belong to one conversation. The merge helper deliberately protects
    // live mid-run TODO edits from stale lifecycle snapshots, so reset them via
    // the fresh partial-update path when a new session is minted. The same
    // goes for the hydration record (keyed by a compaction count that has just
    // restarted at 0) and harness account pins (scoped to one conversation).
    await SessionStore.update(storePath, sessionKey, async () => ({
      todos: undefined,
      todoLists: undefined,
      hydrated: undefined,
      searchedRepos: undefined,
      harnessAccounts: undefined,
      ignoredRuleModel: undefined,
      postCompactionHold: undefined,
    }));
    delete sessionEntry.searchedRepos;
    delete sessionStore[sessionKey]?.searchedRepos;
    delete sessionEntry.harnessAccounts;
    delete sessionStore[sessionKey]?.harnessAccounts;
    delete sessionEntry.ignoredRuleModel;
    delete sessionStore[sessionKey]?.ignoredRuleModel;
    delete sessionEntry.postCompactionHold;
    delete sessionStore[sessionKey]?.postCompactionHold;
    forgetSessionStickyAccounts(sessionKey);
  }
  if (retiredLegacyMainDelivery) {
    await SessionStore.upsert(storePath, retiredLegacyMainDelivery.key, retiredLegacyMainDelivery.entry);
  }
  // Maintenance is warn-only here (the operator's "do not prune" posture). The
  // active-session eviction warning is evaluated from BOUNDED indexed queries (the
  // active entry's updatedAt was just point-persisted above, the total count, and
  // the count of newer entries) instead of scanning the whole map; the heavy
  // prune/cap/disk work stays on the rare whole-store save.
  const maintenance = resolveMaintenanceConfig();
  if (maintenance.mode === "warn") {
    const activeUpdatedAt = SessionStore.getUpdatedAt(storePath, sessionKey);
    const warning = getActiveSessionMaintenanceWarning({
      activeSessionKey: sessionKey,
      activeUpdatedAt,
      totalEntries: SessionStore.count(storePath),
      newerThanActiveCount:
        activeUpdatedAt !== undefined ? countSessionEntriesNewerThan(storePath, activeUpdatedAt) : 0,
      pruneAfterMs: maintenance.pruneAfterMs,
      maxEntries: maintenance.maxEntries,
    });
    if (warning) {
      await deliverSessionMaintenanceWarning({ cfg, sessionKey, entry: sessionEntry, warning });
    }
  }

  // Archive old transcript so it doesn't accumulate on disk (#14869).
  if (previousSessionEntry?.sessionId) {
    archiveSessionTranscripts({
      sessionId: previousSessionEntry.sessionId,
      storePath,
      sessionFile: previousSessionEntry.sessionFile,
      agentId,
      reason: "reset",
    });
  }

  // A channel can make a chat's row before its first message opens it (a last route), so that message is no new
  // session and fires no `session_start`, which is what names the session id in the catalogue. Trash needs it there.
  if (!isNewSession) {
    recordChatGeneration({
      sessionKey,
      agentId,
      sessionId: sessionEntry.sessionId,
      playerOneSessionVersion: sessionEntry.playerOneSessionVersion,
      warn: (message) => log.warn(message),
    });
  }

  const sessionCtx: TemplateContext = {
    ...ctx,
    // Keep BodyStripped aligned with Body (best default for agent prompts).
    // RawBody is reserved for command/directive parsing and may omit context.
    BodyStripped: normalizeInboundTextNewlines(
      ctx.BodyForAgent ?? ctx.Body ?? ctx.CommandBody ?? ctx.RawBody ?? ctx.BodyForCommands ?? "",
    ),
    SessionId: sessionId,
    IsNewSession: isNewSession ? "true" : "false",
  };

  // Run session plugin hooks (fire-and-forget)
  const hookRunner = getGlobalHookRunner();
  if (hookRunner && isNewSession) {
    const effectiveSessionId = sessionId ?? "";

    // If replacing an existing session, fire session_end for the old one
    if (previousSessionEntry?.sessionId && previousSessionEntry.sessionId !== effectiveSessionId) {
      if (hookRunner.hasHooks("session_end")) {
        const payload = buildSessionEndHookPayload({
          sessionId: previousSessionEntry.sessionId,
          sessionKey,
          cfg,
        });
        void hookRunner.runSessionEnd(payload.event, payload.context).catch(() => {});
      }
    }

    // Fire session_start for the new session
    if (hookRunner.hasHooks("session_start")) {
      const payload = buildSessionStartHookPayload({
        sessionId: effectiveSessionId,
        sessionKey,
        cfg,
        resumedFrom: previousSessionEntry?.sessionId,
        playerOneSessionVersion: sessionEntry.playerOneSessionVersion,
      });
      void hookRunner.runSessionStart(payload.event, payload.context).catch(() => {});
    }
  }

  return {
    sessionCtx,
    sessionEntry,
    previousSessionEntry,
    sessionStore,
    sessionKey,
    sessionId: sessionId ?? crypto.randomUUID(),
    isNewSession,
    systemSent,
    abortedLastRun,
    storePath,
    sessionScope,
    groupResolution,
    isGroup,
    triggerBodyNormalized,
  };
}
