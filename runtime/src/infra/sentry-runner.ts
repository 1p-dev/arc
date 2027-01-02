import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hasOutboundReplyContent, resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { resolveAgentConfig, resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { markCliOwnerRun } from "../agents/cli-owner-runs.js";
import { appendCronStyleCurrentTimeLine } from "../agents/current-time.js";
import { isHarnessSession } from "../agents/harness-permissions/index.js";
import { resolveEffectiveMessagesConfig } from "../agents/identity.js";
import { isCliProvider } from "../agents/model-selection.js";
import { isOperatorMainSessionForOwnerAuthority } from "../agents/operator-main-session.js";
import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import { scheduledEventProvenance } from "../agents/turn-origin.js";
import { DEFAULT_SENTRY_FILENAME, LEGACY_SENTRY_FILENAME } from "../agents/workspace.js";
import { getReplyFromConfig } from "../auto-reply/reply.js";
import { resolveSentryReplyPayload } from "../auto-reply/sentry-reply-payload.js";
import {
  DEFAULT_SENTRY_ACK_MAX_CHARS,
  isSentryContentEffectivelyEmpty,
  resolveSentryPrompt as resolveSentryPromptText,
  stripSentryToken,
} from "../auto-reply/sentry.js";
import { SENTRY_TOKEN } from "../auto-reply/tokens.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import { getChannelPlugin } from "../channels/plugins/index.js";
import type { ChannelHeartbeatDeps } from "../channels/plugins/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import {
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveSessionFilePath,
  resolveStorePath,
  type SessionEntry,
  SessionStore,
} from "../config/sessions.js";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
import { resolveCronSession } from "../cron/isolated-agent/session.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getQueueSize } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { tellOperatorChatIsDamaged } from "../sessions/damaged-chat-notice.js";
import { readDamagedChat } from "../sessions/damaged-chat.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { sessionSettingsSlot } from "../sessions/settings-change.js";
import { escapeRegExp } from "../utils.js";
import { clearAgentRunContext, registerAgentRunContext } from "./agent-events.js";
import { formatErrorMessage, hasErrnoCode } from "./errors.js";
import type { OutboundSendDeps } from "./outbound/deliver.js";
import { deliverOutboundPayloads } from "./outbound/deliver.js";
import { buildOutboundSessionContext } from "./outbound/session-context.js";
import { resolveSentryDeliveryTarget, resolveSentrySenderContext } from "./outbound/targets.js";
import { canRequestOutsideEventsFollowup, recordOutsideEventsFollowupRun } from "./outside-wake-limit.js";
import { isWithinActiveHours } from "./sentry-active-hours.js";
import {
  buildExecEventPrompt,
  buildCronEventPrompt,
  buildOutsideEventsPrompt,
  isCronSystemEvent,
  isExecCompletionEvent,
} from "./sentry-events-filter.js";
import { emitSentryEvent, resolveIndicatorType } from "./sentry-events.js";
import { resolveSentryReasonKind } from "./sentry-reason.js";
import { isSentryEnabledForAgent, resolveSentryIntervalMs } from "./sentry-summary.js";
import { resolveSentryVisibility } from "./sentry-visibility.js";
import {
  areSentryEnabled,
  type SentryRunResult,
  type SentryWakeHandler,
  requestSentryNow,
  setSentryEnabled,
  setSentryWakeHandler,
} from "./sentry-wake.js";
import { resolveSystemEventOriginClass } from "./system-event-origin.js";
import {
  drainSystemEventEntries,
  enqueueSystemEvent,
  peekSystemEventEntries,
  type SystemEvent,
} from "./system-events.js";

export type SentryDeps = OutboundSendDeps &
  ChannelHeartbeatDeps & {
    runtime?: RuntimeEnv;
    getQueueSize?: (lane?: string) => number;
    nowMs?: () => number;
  };

const log = createSubsystemLogger("gateway/sentry");

export { areSentryEnabled, setSentryEnabled };
export {
  isSentryEnabledForAgent,
  resolveSentryIntervalMs,
  resolveSentrySummaryForAgent,
  type SentrySummary,
} from "./sentry-summary.js";
import { cutTranscriptBackTo } from "../sessions/transcript-file.js";

type SentryConfig = AgentDefaultsConfig["sentry"];
type SentryAgent = {
  agentId: string;
  sentry?: SentryConfig;
};

export { isCronSystemEvent };

type SentryAgentState = {
  agentId: string;
  sentry?: SentryConfig;
  intervalMs: number;
  lastRunMs?: number;
  nextDueMs: number;
};

export type SentryRunner = {
  stop: () => void;
  updateConfig: (cfg: PlayerOneConfig) => void;
};

function hasExplicitSentryAgents(cfg: PlayerOneConfig) {
  const list = cfg.agents?.list ?? [];
  return list.some((entry) => Boolean(entry?.sentry));
}

function resolveSentryConfig(cfg: PlayerOneConfig, agentId?: string): SentryConfig | undefined {
  const defaults = cfg.agents?.defaults?.sentry;
  if (!agentId) {
    return defaults;
  }
  const overrides = resolveAgentConfig(cfg, agentId)?.sentry;
  if (!defaults && !overrides) {
    return overrides;
  }
  return { ...defaults, ...overrides };
}

function resolveSentryAgents(cfg: PlayerOneConfig): SentryAgent[] {
  const list = cfg.agents?.list ?? [];
  if (hasExplicitSentryAgents(cfg)) {
    return list
      .filter((entry) => entry?.sentry)
      .map((entry) => {
        const id = normalizeAgentId(entry.id);
        return { agentId: id, sentry: resolveSentryConfig(cfg, id) };
      })
      .filter((entry) => entry.agentId);
  }
  const fallbackId = resolveDefaultAgentId(cfg);
  return [{ agentId: fallbackId, sentry: resolveSentryConfig(cfg, fallbackId) }];
}

export function resolveSentryPrompt(cfg: PlayerOneConfig, sentry?: SentryConfig) {
  return resolveSentryPromptText(sentry?.prompt ?? cfg.agents?.defaults?.sentry?.prompt);
}

function resolveSentryAckMaxChars(cfg: PlayerOneConfig, sentry?: SentryConfig) {
  return Math.max(0, sentry?.ackMaxChars ?? cfg.agents?.defaults?.sentry?.ackMaxChars ?? DEFAULT_SENTRY_ACK_MAX_CHARS);
}

function resolveSentrySession(cfg: PlayerOneConfig, agentId?: string) {
  const sessionCfg = cfg.session;
  const scope = sessionCfg?.scope ?? "per-sender";
  const resolvedAgentId = normalizeAgentId(agentId ?? resolveDefaultAgentId(cfg));
  const mainSessionKey = scope === "global" ? "global" : resolveAgentMainSessionKey({ cfg, agentId: resolvedAgentId });
  const storeAgentId = scope === "global" ? resolveDefaultAgentId(cfg) : resolvedAgentId;
  const storePath = resolveStorePath(sessionCfg?.store, {
    agentId: storeAgentId,
  });
  const mainEntry = SessionStore.get(storePath, mainSessionKey);

  if (scope === "global") {
    return { sessionKey: mainSessionKey, storePath, entry: mainEntry };
  }

  // Sentry is an ambient monitor, so it always owns the agent's canonical main
  // session. Session-targeted continuations use the durable session-input rail.
  return { sessionKey: mainSessionKey, storePath, entry: mainEntry };
}

function resolveSentryReasoningPayloads(replyResult: ReplyPayload | ReplyPayload[] | undefined): ReplyPayload[] {
  const payloads = Array.isArray(replyResult) ? replyResult : replyResult ? [replyResult] : [];
  return payloads.filter((payload) => {
    const text = typeof payload.text === "string" ? payload.text : "";
    return text.trimStart().startsWith("Reasoning:");
  });
}

async function restoreSentryUpdatedAt(params: { storePath: string; sessionKey: string; updatedAt?: number }) {
  const { storePath, sessionKey, updatedAt } = params;
  if (typeof updatedAt !== "number") {
    return;
  }
  const entry = SessionStore.get(storePath, sessionKey);
  if (!entry) {
    return;
  }
  const nextUpdatedAt = Math.max(entry.updatedAt ?? 0, updatedAt);
  if (entry.updatedAt === nextUpdatedAt) {
    return;
  }
  await SessionStore.update(storePath, sessionKey, async (nextEntry) => {
    const resolvedUpdatedAt = Math.max(nextEntry.updatedAt ?? 0, updatedAt);
    if (nextEntry.updatedAt === resolvedUpdatedAt) {
      return null;
    }
    return { updatedAt: resolvedUpdatedAt };
  });
}

/**
 * Prune sentry transcript entries by truncating the file back to a previous size.
 * This removes the user+assistant turns that were written during a SENTRY_OK run,
 * preventing context pollution from zero-information exchanges.
 */
async function pruneSentryTranscript(params: { transcriptPath?: string; preSentrySize?: number }) {
  const { transcriptPath, preSentrySize } = params;
  if (!transcriptPath || typeof preSentrySize !== "number" || preSentrySize < 0) {
    return;
  }
  try {
    // Only if the file grew during the sentry run, and never through a link in its place (#169): a link to
    // `1p.json` was truncated by path.
    await cutTranscriptBackTo(transcriptPath, preSentrySize);
  } catch {
    // File may not exist or may have been removed - ignore errors
  }
}

/**
 * Get the transcript file path and its current size before a sentry run.
 * Returns undefined values if the session or transcript doesn't exist yet.
 */
async function captureTranscriptState(params: {
  storePath: string;
  sessionKey: string;
  agentId?: string;
}): Promise<{ transcriptPath?: string; preSentrySize?: number }> {
  const { storePath, sessionKey, agentId } = params;
  try {
    const entry = SessionStore.get(storePath, sessionKey);
    if (!entry?.sessionId) {
      return {};
    }
    const transcriptPath = resolveSessionFilePath(entry.sessionId, entry, {
      agentId,
      sessionsDir: path.dirname(storePath),
    });
    const stat = await fs.stat(transcriptPath);
    return { transcriptPath, preSentrySize: stat.size };
  } catch {
    // Session or transcript doesn't exist yet - nothing to prune
    return {};
  }
}

function stripLeadingSentryResponsePrefix(text: string, responsePrefix: string | undefined): string {
  const normalizedPrefix = responsePrefix?.trim();
  if (!normalizedPrefix) {
    return text;
  }

  // Require a boundary after the configured prefix so short prefixes like "Hi"
  // do not strip the beginning of normal words like "History".
  const prefixPattern = new RegExp(`^${escapeRegExp(normalizedPrefix)}(?=$|\\s|[\\p{P}\\p{S}])\\s*`, "iu");
  return text.replace(prefixPattern, "");
}

function normalizeSentryReply(payload: ReplyPayload, responsePrefix: string | undefined, ackMaxChars: number) {
  const rawText = typeof payload.text === "string" ? payload.text : "";
  const textForStrip = stripLeadingSentryResponsePrefix(rawText, responsePrefix);
  const stripped = stripSentryToken(textForStrip, {
    mode: "sentry",
    maxAckChars: ackMaxChars,
  });
  const hasMedia = resolveSendableOutboundReplyParts(payload).hasMedia;
  if (stripped.shouldSkip && !hasMedia) {
    return {
      shouldSkip: true,
      text: "",
      hasMedia,
    };
  }
  let finalText = stripped.text;
  if (responsePrefix && finalText && !finalText.startsWith(responsePrefix)) {
    finalText = `${responsePrefix} ${finalText}`;
  }
  return { shouldSkip: false, text: finalText, hasMedia };
}

type SentryReasonFlags = {
  isExecEventReason: boolean;
  isCronEventReason: boolean;
  isWakeReason: boolean;
  isHookReason: boolean;
  isOutsideEventsReason: boolean;
};

/** The skip of a run that only outside events start, while the agent's main chat runs on a coding harness. */
const HARNESS_CHAT_SKIP_REASON = "harness-chat";

type SentrySkipReason = "empty-sentry-file" | "no-outside-events" | typeof HARNESS_CHAT_SKIP_REASON;

type SentryPreflight = SentryReasonFlags & {
  session: ReturnType<typeof resolveSentrySession>;
  pendingEventEntries: ReturnType<typeof peekSystemEventEntries>;
  insideEventEntries: ReturnType<typeof peekSystemEventEntries>;
  outsideEventEntries: ReturnType<typeof peekSystemEventEntries>;
  runOutsideEvents: boolean;
  hasTaggedCronEvents: boolean;
  shouldInspectPendingEvents: boolean;
  skipReason?: SentrySkipReason;
};

function resolveSentryReasonFlags(reason?: string): SentryReasonFlags {
  const reasonKind = resolveSentryReasonKind(reason);
  return {
    isExecEventReason: reasonKind === "exec-event",
    isCronEventReason: reasonKind === "cron",
    isWakeReason: reasonKind === "wake" || reasonKind === "hook" || reasonKind === "outside-events",
    isHookReason: reasonKind === "hook",
    isOutsideEventsReason: reasonKind === "outside-events",
  };
}

type SentryPreflightParams = {
  cfg: PlayerOneConfig;
  agentId: string;
  sentry?: SentryConfig;
  reason?: string;
};

/**
 * What this heartbeat runs, or why it does not. In a chat on a coding harness, outside events start no run: they stay
 * queued on the chat. Judged by the main chat's key, so an isolated heartbeat follows the chat its events were sent to.
 */
async function resolveSentryPreflight(params: SentryPreflightParams): Promise<SentryPreflight> {
  const preflight = await classifySentryRun(params);
  if (preflight.skipReason || !preflight.runOutsideEvents) {
    return preflight;
  }
  const { sessionKey } = preflight.session;
  if (!isHarnessSession(params.cfg, sessionKey)) {
    return preflight;
  }
  log.warn(
    `sentry: no heartbeat started for outside events in ${sessionKey}: the chat runs on a coding harness (${preflight.outsideEventEntries.length} waiting)`,
  );
  return { ...preflight, skipReason: HARNESS_CHAT_SKIP_REASON };
}

async function classifySentryRun(params: SentryPreflightParams): Promise<SentryPreflight> {
  const reasonFlags = resolveSentryReasonFlags(params.reason);
  const session = resolveSentrySession(params.cfg, params.agentId);
  const pendingEventEntries = peekSystemEventEntries(session.sessionKey);
  const insideEventEntries = pendingEventEntries.filter(
    (event) => resolveSystemEventOriginClass(event.origin) === "inside",
  );
  const outsideEventEntries = pendingEventEntries.filter(
    (event) => resolveSystemEventOriginClass(event.origin) === "outside",
  );
  const hasOutsideEvents = outsideEventEntries.length > 0;
  const hasInsideEvents = insideEventEntries.length > 0;
  const hasTaggedCronEvents = insideEventEntries.some((event) => event.contextKey?.startsWith("cron:"));
  const shouldInspectPendingEvents =
    reasonFlags.isExecEventReason || reasonFlags.isCronEventReason || hasTaggedCronEvents;
  const shouldBypassFileGates =
    reasonFlags.isExecEventReason || reasonFlags.isCronEventReason || reasonFlags.isWakeReason || hasTaggedCronEvents;
  const basePreflight = {
    ...reasonFlags,
    session,
    pendingEventEntries,
    insideEventEntries,
    outsideEventEntries,
    hasTaggedCronEvents,
    shouldInspectPendingEvents,
  };

  if (reasonFlags.isOutsideEventsReason) {
    if (!hasOutsideEvents) {
      return {
        ...basePreflight,
        runOutsideEvents: true,
        skipReason: "no-outside-events",
      };
    }
    return {
      ...basePreflight,
      runOutsideEvents: true,
    };
  }

  if (reasonFlags.isHookReason && hasOutsideEvents) {
    return {
      ...basePreflight,
      runOutsideEvents: true,
    };
  }

  if (shouldBypassFileGates) {
    // Run inside work first whenever inside events exist; otherwise drain pending outside events in their own run.
    const runOutsideEvents = !hasInsideEvents && hasOutsideEvents;
    return {
      ...basePreflight,
      runOutsideEvents,
    };
  }

  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  // Read SENTRY.md for the empty-file gate, falling back to the legacy
  // HEARTBEAT.md filename for workspaces created before the rename.
  for (const filename of [DEFAULT_SENTRY_FILENAME, LEGACY_SENTRY_FILENAME]) {
    const sentryFilePath = path.join(workspaceDir, filename);
    try {
      const sentryFileContent = await fs.readFile(sentryFilePath, "utf-8");
      if (isSentryContentEffectivelyEmpty(sentryFileContent)) {
        if (hasOutsideEvents) {
          return {
            ...basePreflight,
            runOutsideEvents: true,
          };
        }
        return {
          ...basePreflight,
          runOutsideEvents: false,
          skipReason: "empty-sentry-file",
        };
      }
      // File exists with actionable content -> run inside heartbeat (outside events follow in a separate run).
      return {
        ...basePreflight,
        runOutsideEvents: false,
      };
    } catch (err: unknown) {
      if (hasErrnoCode(err, "ENOENT")) {
        // Try the next candidate filename (legacy) before deciding.
        continue;
      }
      // For other read errors, proceed with the run as before.
      return {
        ...basePreflight,
        runOutsideEvents: false,
      };
    }
  }

  // Neither SENTRY.md nor a legacy HEARTBEAT.md exists. If outside events are
  // waiting (e.g. a rate-limited wake downgraded to next-sentry), run the
  // separate outside-events turn; otherwise skip the LLM call.
  if (hasOutsideEvents) {
    return {
      ...basePreflight,
      runOutsideEvents: true,
    };
  }
  return {
    ...basePreflight,
    runOutsideEvents: false,
    skipReason: "empty-sentry-file",
  };
}

type SentryPromptResolution = {
  prompt: string;
  hasExecCompletion: boolean;
  hasCronEvents: boolean;
  cronEventEntries: readonly SystemEvent[];
  runOutsideEvents: boolean;
  trustedRunAuthority?: "owner";
  /** For a turn scheduled jobs' events start: its provenance, with their origin (`scheduledEventProvenance`). */
  scheduledProvenance?: InputProvenance;
  /** Most outside non-operator origin carried by pending outside events (outside-events run only). */
  wakeOutsideOrigin?: MessageOrigin;
};

function appendSentryWorkspacePathHint(prompt: string, workspaceDir: string): string {
  if (!/sentry\.md/i.test(prompt)) {
    return prompt;
  }
  const sentryFilePath = path.join(workspaceDir, DEFAULT_SENTRY_FILENAME).replace(/\\/g, "/");
  const hint = `When reading SENTRY.md, use workspace file ${sentryFilePath} (exact case). Do not read docs/sentry.md.`;
  if (prompt.includes(hint)) {
    return prompt;
  }
  return `${prompt}\n${hint}`;
}

/** A scheduled job's event: what a cron wake builds its prompt from. */
function isCronWakeEvent(event: SystemEvent, isCronEventReason: boolean): boolean {
  return (isCronEventReason || event.contextKey?.startsWith("cron:") === true) && isCronSystemEvent(event.text);
}

function resolveSentryRunPrompt(params: {
  cfg: PlayerOneConfig;
  sentry?: SentryConfig;
  preflight: SentryPreflight;
  canRelayToUser: boolean;
  workspaceDir: string;
}): SentryPromptResolution {
  if (params.preflight.runOutsideEvents) {
    const wakeOutsideOrigin = resolvePendingWakeOutsideOrigin(params.preflight.outsideEventEntries);
    return {
      prompt: buildOutsideEventsPrompt({ deliverToUser: params.canRelayToUser }),
      hasExecCompletion: false,
      hasCronEvents: false,
      cronEventEntries: [],
      runOutsideEvents: true,
      wakeOutsideOrigin,
    };
  }

  const pendingEventEntries = params.preflight.insideEventEntries;
  const pendingEvents = params.preflight.shouldInspectPendingEvents
    ? pendingEventEntries.map((event) => event.text)
    : [];
  const candidateCronEventEntries = pendingEventEntries.filter((event) =>
    isCronWakeEvent(event, params.preflight.isCronEventReason),
  );
  const trustedCronEventEntries = candidateCronEventEntries.filter((event) => event.runAuthority === "owner");
  const hasExecCompletion = pendingEvents.some(isExecCompletionEvent);
  // A cron wake can share the queue with model-change notices and other
  // unrelated system events. Once the trusted cron service has supplied an
  // owner-authorised event, build the privileged turn only from those marked
  // entries. The authority-aware drain applies the same filter later, so
  // ordinary notices remain queued for an ordinary turn.
  const trustedRunAuthority = !hasExecCompletion && trustedCronEventEntries.length > 0 ? ("owner" as const) : undefined;
  const cronEventEntries = trustedRunAuthority ? trustedCronEventEntries : candidateCronEventEntries;
  const cronEvents = cronEventEntries.map((event) => event.text);
  const hasCronEvents = cronEvents.length > 0;
  const basePrompt = hasExecCompletion
    ? buildExecEventPrompt({ deliverToUser: params.canRelayToUser })
    : hasCronEvents
      ? buildCronEventPrompt(cronEvents, { deliverToUser: params.canRelayToUser })
      : resolveSentryPrompt(params.cfg, params.sentry);
  const prompt = appendSentryWorkspacePathHint(basePrompt, params.workspaceDir);
  // A turn the scheduled jobs' events start carries the most outside of the
  // origins of the turns that set them (none when one has none).
  const scheduledProvenance =
    !hasExecCompletion && hasCronEvents ? scheduledEventProvenance(cronEventEntries) : undefined;

  return {
    prompt,
    hasExecCompletion,
    hasCronEvents,
    cronEventEntries: hasExecCompletion ? [] : cronEventEntries,
    runOutsideEvents: false,
    trustedRunAuthority,
    scheduledProvenance,
  };
}

/**
 * Pure. Most outside non-operator origin carried by any pending outside system event (e.g. a software
 * caller's `wake`, origin `"api"`, or a webhook, origin `"hook"`), or undefined when none is outside.
 */
export function resolvePendingWakeOutsideOrigin(
  pendingEventEntries: readonly { origin?: MessageOrigin }[],
): MessageOrigin | undefined {
  let wakeOutsideOrigin: MessageOrigin | undefined;
  for (const event of pendingEventEntries) {
    if (event.origin !== undefined && event.origin !== "operator") {
      wakeOutsideOrigin =
        wakeOutsideOrigin === undefined ? event.origin : moreOutsideOrigin(wakeOutsideOrigin, event.origin);
    }
  }
  return wakeOutsideOrigin;
}

function isSameSystemEvent(a: SystemEvent, b: SystemEvent): boolean {
  return (
    a.ts === b.ts &&
    a.text === b.text &&
    a.contextKey === b.contextKey &&
    a.origin === b.origin &&
    a.runAuthority === b.runAuthority
  );
}

/**
 * Give main back those of the events it moved to `<main>:sentry` that the run has not drained. The run's own drain
 * empties that queue, so what is left of them is what it did not reach, and no later wake looks for it. Anything else
 * queued there is not touched.
 */
function returnUndrainedInsideEvents(params: {
  mainSessionKey: string;
  isolatedSessionKey: string;
  moved: readonly SystemEvent[];
}): void {
  const undrained = drainSystemEventEntries(params.isolatedSessionKey, {
    originClass: "inside",
    where: (event) => params.moved.some((movedEvent) => isSameSystemEvent(event, movedEvent)),
  });
  enqueueMovedSystemEvents(params.mainSessionKey, undrained);
}

function enqueueMovedSystemEvents(targetSessionKey: string, events: readonly SystemEvent[]): void {
  for (const event of events) {
    enqueueSystemEvent(event.text, {
      sessionKey: targetSessionKey,
      contextKey: event.contextKey,
      runAuthority: event.runAuthority,
      origin: event.origin,
      scheduledJobs: event.scheduledJobs,
      scheduledJobMakers: event.scheduledJobMakers,
      allowDuplicate: true,
      ts: event.ts,
    });
  }
}

function shouldReRequestOutsideEvents(
  wasOutsideRun: boolean,
  before: readonly SystemEvent[],
  after: readonly SystemEvent[],
): boolean {
  if (after.length === 0) {
    return false;
  }
  if (!wasOutsideRun) {
    return true;
  }
  if (after.length !== before.length) {
    return true;
  }
  return after.some(
    (event, index) =>
      event.ts !== before[index]?.ts || event.text !== before[index]?.text || event.origin !== before[index]?.origin,
  );
}

function isOutsideScheduleExemptReason(reason: string | undefined): boolean {
  const kind = resolveSentryReasonKind(reason);
  return kind === "outside-events" || kind === "hook";
}

function shouldAdvanceAgentSchedule(reason: string | undefined, res: SentryRunResult): boolean {
  if (isOutsideScheduleExemptReason(reason)) {
    return false;
  }
  if (res.status === "skipped") {
    // Like an outside-events run, one that stays waiting moves the schedule only when the interval itself was due.
    if (res.reason === HARNESS_CHAT_SKIP_REASON) {
      return resolveSentryReasonKind(reason) === "interval";
    }
    return res.reason !== "disabled" && res.reason !== "no-outside-events";
  }
  if (resolveSentryReasonKind(reason) !== "interval" && res.status === "ran" && res.outsideEventsOnly === true) {
    return false;
  }
  return true;
}

export async function runSentryOnce(opts: {
  cfg?: PlayerOneConfig;
  agentId?: string;
  sessionKey?: string;
  sentry?: SentryConfig;
  reason?: string;
  deps?: SentryDeps;
  /**
   * Called once, the first time the wake's turn may have changed something: a tool call that does not only read, or
   * a command-line backend chosen for it (its tools are not seen here). A one-time task that woke the chat is marked
   * then, so a restart mid-turn does not wake it again.
   */
  onActed?: () => void;
}): Promise<SentryRunResult> {
  const cfg = opts.cfg ?? loadConfig();
  const explicitAgentId = typeof opts.agentId === "string" ? opts.agentId.trim() : "";
  const forcedSessionAgentId = explicitAgentId.length > 0 ? undefined : parseAgentSessionKey(opts.sessionKey)?.agentId;
  const agentId = normalizeAgentId(explicitAgentId || forcedSessionAgentId || resolveDefaultAgentId(cfg));
  const sentry = opts.sentry ?? resolveSentryConfig(cfg, agentId);
  if (!areSentryEnabled()) {
    return { status: "skipped", reason: "disabled" };
  }
  if (!isSentryEnabledForAgent(cfg, agentId)) {
    return { status: "skipped", reason: "disabled" };
  }
  if (!resolveSentryIntervalMs(cfg, undefined, sentry)) {
    return { status: "skipped", reason: "disabled" };
  }

  const startedAt = opts.deps?.nowMs?.() ?? Date.now();
  if (!isWithinActiveHours(cfg, sentry, startedAt)) {
    return { status: "skipped", reason: "quiet-hours" };
  }

  const queueSize = (opts.deps?.getQueueSize ?? getQueueSize)(CommandLane.Main);
  if (queueSize > 0) {
    return { status: "skipped", reason: "requests-in-flight" };
  }

  // Preflight centralizes trigger classification, event inspection, and SENTRY.md gating.
  const preflight = await resolveSentryPreflight({
    cfg,
    agentId,
    sentry,
    reason: opts.reason,
  });
  if (preflight.skipReason) {
    emitSentryEvent({
      status: "skipped",
      reason: preflight.skipReason,
      durationMs: Date.now() - startedAt,
    });
    return { status: "skipped", reason: preflight.skipReason };
  }
  const { entry, sessionKey, storePath } = preflight.session;
  const checkedSessionKey = sentry?.isolatedSession === true ? `${sessionKey}:sentry` : sessionKey;
  if (readDamagedChat(storePath, checkedSessionKey, { mainKey: cfg.session?.mainKey })) {
    log.warn("sentry: skipped, the chat's settings are damaged", { sessionKey: checkedSessionKey });
    tellOperatorChatIsDamaged(checkedSessionKey, { heartbeat: true });
    emitSentryEvent({
      status: "skipped",
      reason: "chat-settings-damaged",
      durationMs: Date.now() - startedAt,
    });
    return { status: "skipped", reason: "chat-settings-damaged" };
  }
  const previousUpdatedAt = entry?.updatedAt;

  // When isolatedSession is enabled, create a fresh session via the same
  // pattern as cron sessionTarget: "isolated". This gives the sentry
  // a new session ID (empty transcript) each run, avoiding the cost of
  // sending the full conversation history (~100K tokens) to the LLM.
  // Delivery routing still uses the main session entry (lastChannel, lastTo).
  const useIsolatedSession = sentry?.isolatedSession === true;
  let runSessionKey = sessionKey;
  let runStorePath = storePath;
  let isolatedEntry: SessionEntry | undefined;
  if (useIsolatedSession) {
    const isolatedKey = `${sessionKey}:sentry`;
    const cronSession = resolveCronSession({
      cfg,
      sessionKey: isolatedKey,
      agentId,
      nowMs: startedAt,
      forceNew: true,
    });
    // Point-write the isolated sentry entry instead of saving the whole
    // store back: the prior saveSessionStore(store) rewrote every session row
    // each sentry and only survived data loss because resolveCronSession
    // had read the entire map first -- both are the per-turn read-all we are
    // removing. upsert touches only this key, leaving sibling sessions intact.
    await SessionStore.upsert(cronSession.storePath, isolatedKey, cronSession.sessionEntry);
    runSessionKey = isolatedKey;
    runStorePath = cronSession.storePath;
    isolatedEntry = cronSession.sessionEntry;
  }

  const delivery = resolveSentryDeliveryTarget({ cfg, entry, sentry });
  const sentryAccountId = sentry?.accountId?.trim();
  if (delivery.reason === "unknown-account") {
    log.warn("sentry: unknown accountId", {
      accountId: delivery.accountId ?? sentryAccountId ?? null,
      target: sentry?.target ?? "none",
    });
  } else if (sentryAccountId) {
    log.info("sentry: using explicit accountId", {
      accountId: delivery.accountId ?? sentryAccountId,
      target: sentry?.target ?? "none",
      channel: delivery.channel,
    });
  }
  const visibility =
    delivery.channel !== "none"
      ? resolveSentryVisibility({
          cfg,
          channel: delivery.channel,
          accountId: delivery.accountId,
        })
      : { showOk: false, showAlerts: true, useIndicator: true };
  const { sender } = resolveSentrySenderContext({ cfg, entry, delivery });
  const responsePrefix = resolveEffectiveMessagesConfig(cfg, agentId, {
    channel: delivery.channel !== "none" ? delivery.channel : undefined,
    accountId: delivery.accountId,
  }).responsePrefix;

  const canRelayToUser = Boolean(delivery.channel !== "none" && delivery.to && visibility.showAlerts);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const {
    prompt,
    hasExecCompletion,
    hasCronEvents,
    cronEventEntries,
    runOutsideEvents,
    trustedRunAuthority,
    scheduledProvenance,
    wakeOutsideOrigin,
  } = resolveSentryRunPrompt({
    cfg,
    sentry,
    preflight,
    canRelayToUser,
    workspaceDir,
  });
  // Plain inside heartbeats on a verified local operator main session carry
  // session-level owner authority for this turn (without minting a sticky stamp),
  // strictly on allow-listed heartbeat reasons and only when the run's drained
  // inside queue holds no arbitrary/untrusted system events (at most runtime
  // session-settings notices). Outside-events runs, exec-event wakes, hook/wake
  // triggers, unknown reasons, and cron wakes never use this path: cron wakes
  // derive owner authority solely from `TrustedRunAuthority: "owner"`.
  const sentryReasonKind = resolveSentryReasonKind(opts.reason);
  const allowedPlainInsideReason =
    opts.reason === undefined ||
    sentryReasonKind === "interval" ||
    sentryReasonKind === "retry" ||
    sentryReasonKind === "manual";
  // Re-peek live rather than relying on the pre-readFile preflight snapshot so
  // any inside system event enqueued after preflight disqualifies this path, and
  // pair `SessionOwnerAuthority: true` with `SystemEventDrainFilter: "session-settings-only"`
  // so any non-settings event arriving before `get-reply-run` drains remains queued
  // for an ordinary unprivileged turn.
  const liveMainInsideEvents = peekSystemEventEntries(sessionKey, { originClass: "inside" });
  const liveRunInsideEvents = useIsolatedSession
    ? peekSystemEventEntries(runSessionKey, { originClass: "inside" })
    : liveMainInsideEvents;
  const hasLiveTaggedCronEvents =
    preflight.hasTaggedCronEvents || liveMainInsideEvents.some((event) => event.contextKey?.startsWith("cron:"));
  const insideQueueAllowsPlainOwnerAuthority = liveRunInsideEvents.every(
    (event) => sessionSettingsSlot(event.contextKey) !== undefined,
  );
  const plainInsideSentryOwnerAuthority =
    !runOutsideEvents &&
    !hasExecCompletion &&
    !hasCronEvents &&
    !hasLiveTaggedCronEvents &&
    allowedPlainInsideReason &&
    insideQueueAllowsPlainOwnerAuthority &&
    isOperatorMainSessionForOwnerAuthority({
      cfg,
      sessionKey,
      entry,
      ...(useIsolatedSession ? { isolatedSessionKey: runSessionKey, isolatedEntry } : {}),
    });
  const ctx = {
    Body: appendCronStyleCurrentTimeLine(
      prompt,
      cfg,
      startedAt,
      operatorTimeZoneForTurn({ agentId, sessionKey: runSessionKey }),
    ),
    From: sender,
    To: sender,
    OriginatingChannel: delivery.channel !== "none" ? delivery.channel : undefined,
    OriginatingTo: delivery.to,
    AccountId: delivery.accountId,
    MessageThreadId: delivery.threadId,
    // Run-origin tag consumed by the reply/model-routing layer; kept as the
    // stable internal "heartbeat" class so the model router still identifies it.
    Provider: hasExecCompletion ? "exec-event" : hasCronEvents ? "cron-event" : "heartbeat",
    ...(trustedRunAuthority ? { TrustedRunAuthority: trustedRunAuthority } : {}),
    ...(plainInsideSentryOwnerAuthority
      ? { SessionOwnerAuthority: true, SystemEventDrainFilter: "session-settings-only" as const }
      : {}),
    // A turn scheduled jobs' events start carries the origin of the turns that set them.
    // Outside-events runs carry their most outside origin so #1081's dispatch gate keeps them
    // off owner tools and get-reply-run drains outside events only. Plain inside heartbeats and
    // exec-event wakes carry internal_system provenance with no origin so turn-origin resolves
    // them from their session's own origin (Design Gate item 2).
    InputProvenance:
      scheduledProvenance ??
      (runOutsideEvents
        ? ({
            kind: "internal_system",
            sourceChannel: "outside-events",
            sourceTool: "sentry.outside_events",
            ...(wakeOutsideOrigin ? { origin: wakeOutsideOrigin } : {}),
          } satisfies InputProvenance)
        : ({
            kind: "internal_system",
            sourceChannel: hasExecCompletion ? "exec-event" : "heartbeat",
            sourceTool: hasExecCompletion ? "sentry.exec_event" : "sentry.heartbeat",
          } satisfies InputProvenance)),
    SessionKey: runSessionKey,
  };
  if (!visibility.showAlerts && !visibility.showOk && !visibility.useIndicator) {
    emitSentryEvent({
      status: "skipped",
      reason: "alerts-disabled",
      durationMs: Date.now() - startedAt,
      channel: delivery.channel !== "none" ? delivery.channel : undefined,
      accountId: delivery.accountId,
    });
    return { status: "skipped", reason: "alerts-disabled" };
  }

  const sentryOkText = responsePrefix ? `${responsePrefix} ${SENTRY_TOKEN}` : SENTRY_TOKEN;
  const outboundSession = buildOutboundSessionContext({
    cfg,
    agentId,
    sessionKey,
  });
  const canAttemptSentryOk = Boolean(visibility.showOk && delivery.channel !== "none" && delivery.to);
  const maybeSendSentryOk = async () => {
    if (!canAttemptSentryOk || delivery.channel === "none" || !delivery.to) {
      return false;
    }
    const sentryPlugin = getChannelPlugin(delivery.channel);
    if (sentryPlugin?.heartbeat?.checkReady) {
      const readiness = await sentryPlugin.heartbeat.checkReady({
        cfg,
        accountId: delivery.accountId,
        deps: opts.deps,
      });
      if (!readiness.ok) {
        return false;
      }
    }
    await deliverOutboundPayloads({
      cfg,
      channel: delivery.channel,
      to: delivery.to,
      accountId: delivery.accountId,
      threadId: delivery.threadId,
      payloads: [{ text: sentryOkText }],
      session: outboundSession,
      deps: opts.deps,
    });
    return true;
  };

  const ranResult = (): SentryRunResult => ({
    status: "ran",
    durationMs: Date.now() - startedAt,
    ...(runOutsideEvents ? { outsideEventsOnly: true } : {}),
  });

  let ranReply = false;
  let movedOutsideToIsolated = false;
  let movedInside: readonly SystemEvent[] = [];
  let acted = false;
  const markActed = () => {
    if (acted) {
      return;
    }
    acted = true;
    try {
      opts.onActed?.();
    } catch {
      // The mark is best effort: the wake goes on.
    }
  };
  try {
    if (runOutsideEvents) {
      recordOutsideEventsFollowupRun(sessionKey, startedAt);
    }
    // Capture transcript state before the sentry run so we can prune if SENTRY_OK.
    // For isolated sessions, capture the isolated transcript (not the main session's).
    const transcriptState = await captureTranscriptState({
      storePath: runStorePath,
      sessionKey: runSessionKey,
      agentId,
    });

    const sentryModelOverride = sentry?.model?.trim() || undefined;
    const suppressToolErrorWarnings = sentry?.suppressToolErrorWarnings === true;
    const bootstrapContextMode: "lightweight" | undefined = sentry?.lightContext === true ? "lightweight" : undefined;
    // The reply pipeline's run-class option keys (isSentry / sentryModelOverride)
    // are the stable internal contract the model router keys off; only the
    // operator-facing config field is renamed (sentry.model -> sentryModelOverride here).
    const replyOpts = sentryModelOverride
      ? {
          isSentry: true,
          sentryModelOverride: sentryModelOverride,
          suppressToolErrorWarnings,
          bootstrapContextMode,
        }
      : { isSentry: true, suppressToolErrorWarnings, bootstrapContextMode };
    if (useIsolatedSession && runOutsideEvents) {
      // Isolated outside runs execute on `<main>:sentry` while outside events queue on `sessionKey` (main).
      // Transfer main's pending outside events to the isolated session so get-reply-run drains them as untrusted,
      // leaving main's inside events untouched and preventing main's outside queue from ever sitting undrained.
      // Bypass consecutive-duplicate suppression and preserve original timestamps so moving never drops an event.
      const movedOutside = drainSystemEventEntries(sessionKey, { originClass: "outside" });
      if (movedOutside.length > 0) {
        enqueueMovedSystemEvents(runSessionKey, movedOutside);
        movedOutsideToIsolated = true;
      }
    }
    if (useIsolatedSession && !runOutsideEvents && (hasExecCompletion || hasCronEvents)) {
      // The prompt was built from events queued on main (a finished command's, else the scheduled jobs'), and the
      // run drains `<main>:sentry`. Move the events it was built from, so the run drains them there once and main
      // no longer holds them: left on main, every later heartbeat read them again and sent the same prompt again.
      // Only those: inside events that did not build the prompt (notices for main's next ordinary turn) stay. The
      // filter is the one the prompt was built with, so a cron wake with no owner-authorised event, which builds its
      // prompt from every actionable inside event on main, as it always did, moves them with it. Each event keeps the authority and origin it was queued with, and the run keeps
      // the authority it had: the owner-authorised events alone when the prompt took only those, none for a
      // finished command's.
      const toMove = drainSystemEventEntries(sessionKey, {
        originClass: "inside",
        ...(trustedRunAuthority ? { runAuthority: trustedRunAuthority } : {}),
        where: (event) =>
          // A setting's own notice is for main's model, not for this run: it stays on main.
          sessionSettingsSlot(event.contextKey) === undefined &&
          (hasExecCompletion ? isExecCompletionEvent(event.text) : isCronWakeEvent(event, preflight.isCronEventReason)),
      });
      if (toMove.length > 0) {
        enqueueMovedSystemEvents(runSessionKey, toMove);
        movedInside = toMove;
      }
    }
    // The heartbeat in its own session is judged, for a model that runs as a program here, as a heartbeat of the
    // session it is for (`agents/cli-owner-runs.ts`, read by nothing else). Never one carrying outside events.
    const heartbeatRunId = randomUUID();
    const cronJobId =
      hasCronEvents &&
      !hasExecCompletion &&
      !runOutsideEvents &&
      opts.reason?.startsWith("cron:") &&
      !opts.reason.includes(":", 5) &&
      cronEventEntries.some((event) => event.contextKey === opts.reason)
        ? opts.reason.slice(5) || undefined
        : undefined;
    if (cronJobId) {
      registerAgentRunContext(heartbeatRunId, { sessionKey: runSessionKey, cronJobId });
    }
    const releaseHeartbeatMark =
      useIsolatedSession && !runOutsideEvents
        ? markCliOwnerRun(heartbeatRunId, { kind: "isolated-heartbeat", forSessionKey: sessionKey })
        : undefined;
    let replyResult: Awaited<ReturnType<typeof getReplyFromConfig>>;
    try {
      replyResult = await getReplyFromConfig(
        ctx,
        {
          ...replyOpts,
          runId: heartbeatRunId,
          // A run that fails after a call that may have changed something says so: a one-time task is not run again.
          onToolStart: ({ phase, onlyReads }) => {
            if (phase === "start" && onlyReads !== true) {
              markActed();
            }
          },
          // A command-line backend runs its own tools out of sight: choosing it counts as acting.
          onModelSelected: (selected) => {
            if (isCliProvider(selected.provider, cfg)) {
              markActed();
            }
          },
        },
        cfg,
      );
    } finally {
      releaseHeartbeatMark?.();
      if (cronJobId) {
        clearAgentRunContext(heartbeatRunId);
      }
    }
    ranReply = true;
    if (movedInside.length > 0) {
      // A reply that comes back without draining (refused, no model to run on) leaves the moved events on
      // `<main>:sentry`, where no later wake reads them: they go back to main. After a run that drained, nothing is left.
      returnUndrainedInsideEvents({
        mainSessionKey: sessionKey,
        isolatedSessionKey: runSessionKey,
        moved: movedInside,
      });
    }
    const replyPayload = resolveSentryReplyPayload(replyResult);
    const includeReasoning = sentry?.includeReasoning === true;
    const reasoningPayloads = includeReasoning
      ? resolveSentryReasoningPayloads(replyResult).filter((payload) => payload !== replyPayload)
      : [];

    if (!replyPayload || !hasOutboundReplyContent(replyPayload)) {
      await restoreSentryUpdatedAt({
        storePath,
        sessionKey,
        updatedAt: previousUpdatedAt,
      });
      // Prune the transcript to remove SENTRY_OK turns
      await pruneSentryTranscript(transcriptState);
      const okSent = await maybeSendSentryOk();
      emitSentryEvent({
        status: "ok-empty",
        reason: opts.reason,
        durationMs: Date.now() - startedAt,
        channel: delivery.channel !== "none" ? delivery.channel : undefined,
        accountId: delivery.accountId,
        silent: !okSent,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("ok-empty") : undefined,
      });
      return ranResult();
    }

    const ackMaxChars = resolveSentryAckMaxChars(cfg, sentry);
    const normalized = normalizeSentryReply(replyPayload, responsePrefix, ackMaxChars);
    // For exec completion events, don't skip even if the response looks like SENTRY_OK.
    // The model should be responding with exec results, not ack tokens.
    // Also, if normalized.text is empty due to token stripping but we have exec completion,
    // fall back to the original reply text.
    const execFallbackText =
      hasExecCompletion && !normalized.text.trim() && replyPayload.text?.trim() ? replyPayload.text.trim() : null;
    if (execFallbackText) {
      normalized.text = execFallbackText;
      normalized.shouldSkip = false;
    }
    const shouldSkipMain = normalized.shouldSkip && !normalized.hasMedia && !hasExecCompletion;
    if (shouldSkipMain && reasoningPayloads.length === 0) {
      await restoreSentryUpdatedAt({
        storePath,
        sessionKey,
        updatedAt: previousUpdatedAt,
      });
      // Prune the transcript to remove SENTRY_OK turns
      await pruneSentryTranscript(transcriptState);
      const okSent = await maybeSendSentryOk();
      emitSentryEvent({
        status: "ok-token",
        reason: opts.reason,
        durationMs: Date.now() - startedAt,
        channel: delivery.channel !== "none" ? delivery.channel : undefined,
        accountId: delivery.accountId,
        silent: !okSent,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("ok-token") : undefined,
      });
      return ranResult();
    }

    const mediaUrls = resolveSendableOutboundReplyParts(replyPayload).mediaUrls;

    // Suppress duplicate sentrys (same payload) within a short window.
    // This prevents "nagging" when nothing changed but the model repeats the same items.
    const prevSentryText = typeof entry?.lastHeartbeatText === "string" ? entry.lastHeartbeatText : "";
    const prevSentryAt = typeof entry?.lastHeartbeatSentAt === "number" ? entry.lastHeartbeatSentAt : undefined;
    const isDuplicateMain =
      !runOutsideEvents &&
      !shouldSkipMain &&
      !mediaUrls.length &&
      Boolean(prevSentryText.trim()) &&
      normalized.text.trim() === prevSentryText.trim() &&
      typeof prevSentryAt === "number" &&
      startedAt - prevSentryAt < 24 * 60 * 60 * 1000;

    if (isDuplicateMain) {
      await restoreSentryUpdatedAt({
        storePath,
        sessionKey,
        updatedAt: previousUpdatedAt,
      });
      // Prune the transcript to remove duplicate sentry turns
      await pruneSentryTranscript(transcriptState);
      emitSentryEvent({
        status: "skipped",
        reason: "duplicate",
        preview: normalized.text.slice(0, 200),
        durationMs: Date.now() - startedAt,
        hasMedia: false,
        channel: delivery.channel !== "none" ? delivery.channel : undefined,
        accountId: delivery.accountId,
      });
      return ranResult();
    }

    // Reasoning payloads are text-only; any attachments stay on the main reply.
    const previewText = shouldSkipMain
      ? reasoningPayloads
          .map((payload) => payload.text)
          .filter((text): text is string => Boolean(text?.trim()))
          .join("\n")
      : normalized.text;

    if (delivery.channel === "none" || !delivery.to) {
      emitSentryEvent({
        status: "skipped",
        reason: delivery.reason ?? "no-target",
        preview: previewText?.slice(0, 200),
        durationMs: Date.now() - startedAt,
        hasMedia: mediaUrls.length > 0,
        accountId: delivery.accountId,
      });
      return ranResult();
    }

    if (!visibility.showAlerts) {
      await restoreSentryUpdatedAt({
        storePath,
        sessionKey,
        updatedAt: previousUpdatedAt,
      });
      emitSentryEvent({
        status: "skipped",
        reason: "alerts-disabled",
        preview: previewText?.slice(0, 200),
        durationMs: Date.now() - startedAt,
        channel: delivery.channel,
        hasMedia: mediaUrls.length > 0,
        accountId: delivery.accountId,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("sent") : undefined,
      });
      return ranResult();
    }

    const deliveryAccountId = delivery.accountId;
    const sentryPlugin = getChannelPlugin(delivery.channel);
    if (sentryPlugin?.heartbeat?.checkReady) {
      const readiness = await sentryPlugin.heartbeat.checkReady({
        cfg,
        accountId: deliveryAccountId,
        deps: opts.deps,
      });
      if (!readiness.ok) {
        emitSentryEvent({
          status: "skipped",
          reason: readiness.reason,
          preview: previewText?.slice(0, 200),
          durationMs: Date.now() - startedAt,
          hasMedia: mediaUrls.length > 0,
          channel: delivery.channel,
          accountId: delivery.accountId,
        });
        log.info("sentry: channel not ready", {
          channel: delivery.channel,
          reason: readiness.reason,
        });
        return { status: "skipped", reason: readiness.reason };
      }
    }

    await deliverOutboundPayloads({
      cfg,
      channel: delivery.channel,
      to: delivery.to,
      accountId: deliveryAccountId,
      session: outboundSession,
      threadId: delivery.threadId,
      payloads: [
        ...reasoningPayloads,
        ...(shouldSkipMain
          ? []
          : [
              {
                text: normalized.text,
                mediaUrls,
              },
            ]),
      ],
      deps: opts.deps,
    });

    // Record last delivered sentry payload for dedupe (O(1) point write;
    // update() no-ops when the session no longer exists). Outside-events runs
    // do not overwrite the operator heartbeat's dedupe state.
    if (!runOutsideEvents && !shouldSkipMain && normalized.text.trim()) {
      await SessionStore.update(storePath, sessionKey, async () => ({
        lastHeartbeatText: normalized.text,
        lastHeartbeatSentAt: startedAt,
      }));
    }

    emitSentryEvent({
      status: "sent",
      to: delivery.to,
      preview: previewText?.slice(0, 200),
      durationMs: Date.now() - startedAt,
      hasMedia: mediaUrls.length > 0,
      channel: delivery.channel,
      accountId: delivery.accountId,
      indicatorType: visibility.useIndicator ? resolveIndicatorType("sent") : undefined,
    });
    return ranResult();
  } catch (err) {
    if (!ranReply && movedOutsideToIsolated) {
      // If the reply failed before draining `<main>:sentry`, move any still-undrained outside events back
      // onto main ahead of newer arrivals so the next outside-events or interval run drains them without
      // needing a new event, and without duplicating events already drained before the failure.
      const undrainedOnIsolated = drainSystemEventEntries(runSessionKey, { originClass: "outside" });
      if (undrainedOnIsolated.length > 0) {
        const newerOnMain = drainSystemEventEntries(sessionKey, { originClass: "outside" });
        enqueueMovedSystemEvents(sessionKey, [...undrainedOnIsolated, ...newerOnMain]);
      }
    }
    if (!ranReply && movedInside.length > 0) {
      // The reply failed before draining `<main>:sentry`: give the events back to main, so the next wake handles
      // them, and only once.
      returnUndrainedInsideEvents({
        mainSessionKey: sessionKey,
        isolatedSessionKey: runSessionKey,
        moved: movedInside,
      });
    }
    const reason = formatErrorMessage(err);
    emitSentryEvent({
      status: "failed",
      reason,
      durationMs: Date.now() - startedAt,
      channel: delivery.channel !== "none" ? delivery.channel : undefined,
      accountId: delivery.accountId,
      indicatorType: visibility.useIndicator ? resolveIndicatorType("failed") : undefined,
    });
    log.error(`sentry failed: ${reason}`, { error: reason });
    return { status: "failed", reason, ...(acted ? { acted: true as const } : {}) };
  } finally {
    if (ranReply) {
      const remainingOutside = peekSystemEventEntries(sessionKey, { originClass: "outside" });
      const nowMs = opts.deps?.nowMs?.() ?? Date.now();
      if (
        shouldReRequestOutsideEvents(runOutsideEvents, preflight.outsideEventEntries, remainingOutside) &&
        canRequestOutsideEventsFollowup(sessionKey, nowMs)
      ) {
        requestSentryNow({ reason: "outside-events", agentId, sessionKey });
      }
    }
  }
}

export function startSentryRunner(opts: {
  cfg?: PlayerOneConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  runOnce?: typeof runSentryOnce;
}): SentryRunner {
  const runtime = opts.runtime ?? defaultRuntime;
  const runOnce = opts.runOnce ?? runSentryOnce;
  const state = {
    cfg: opts.cfg ?? loadConfig(),
    runtime,
    agents: new Map<string, SentryAgentState>(),
    timer: null as NodeJS.Timeout | null,
    stopped: false,
  };
  let initialized = false;

  const resolveNextDue = (now: number, intervalMs: number, prevState?: SentryAgentState) => {
    if (typeof prevState?.lastRunMs === "number") {
      return prevState.lastRunMs + intervalMs;
    }
    if (prevState && prevState.intervalMs === intervalMs && prevState.nextDueMs > now) {
      return prevState.nextDueMs;
    }
    return now + intervalMs;
  };

  const advanceAgentSchedule = (agent: SentryAgentState, now: number) => {
    agent.lastRunMs = now;
    agent.nextDueMs = now + agent.intervalMs;
  };

  const scheduleNext = () => {
    if (state.stopped) {
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.agents.size === 0) {
      return;
    }
    const now = Date.now();
    let nextDue = Number.POSITIVE_INFINITY;
    for (const agent of state.agents.values()) {
      if (agent.nextDueMs < nextDue) {
        nextDue = agent.nextDueMs;
      }
    }
    if (!Number.isFinite(nextDue)) {
      return;
    }
    const delay = Math.max(0, nextDue - now);
    state.timer = setTimeout(() => {
      state.timer = null;
      requestSentryNow({ reason: "interval", coalesceMs: 0 });
    }, delay);
    state.timer.unref?.();
  };

  const updateConfig = (cfg: PlayerOneConfig) => {
    if (state.stopped) {
      return;
    }
    const now = Date.now();
    const prevAgents = state.agents;
    const prevEnabled = prevAgents.size > 0;
    const nextAgents = new Map<string, SentryAgentState>();
    const intervals: number[] = [];
    for (const agent of resolveSentryAgents(cfg)) {
      const intervalMs = resolveSentryIntervalMs(cfg, undefined, agent.sentry);
      if (!intervalMs) {
        continue;
      }
      intervals.push(intervalMs);
      const prevState = prevAgents.get(agent.agentId);
      const nextDueMs = resolveNextDue(now, intervalMs, prevState);
      nextAgents.set(agent.agentId, {
        agentId: agent.agentId,
        sentry: agent.sentry,
        intervalMs,
        lastRunMs: prevState?.lastRunMs,
        nextDueMs,
      });
    }

    state.cfg = cfg;
    state.agents = nextAgents;
    const nextEnabled = nextAgents.size > 0;
    if (!initialized) {
      if (!nextEnabled) {
        log.info("sentry: disabled", { enabled: false });
      } else {
        log.info("sentry: started", { intervalMs: Math.min(...intervals) });
      }
      initialized = true;
    } else if (prevEnabled !== nextEnabled) {
      if (!nextEnabled) {
        log.info("sentry: disabled", { enabled: false });
      } else {
        log.info("sentry: started", { intervalMs: Math.min(...intervals) });
      }
    }

    scheduleNext();
  };

  const run: SentryWakeHandler = async (params) => {
    if (state.stopped) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies SentryRunResult;
    }
    if (!areSentryEnabled()) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies SentryRunResult;
    }
    if (state.agents.size === 0) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies SentryRunResult;
    }

    const reason = params?.reason;
    const requestedAgentId = params?.agentId ? normalizeAgentId(params.agentId) : undefined;
    const requestedSessionKey = params?.sessionKey?.trim() || undefined;
    const isInterval = reason === "interval";
    const startedAt = Date.now();
    const now = startedAt;
    let ran = false;

    if (requestedSessionKey || requestedAgentId) {
      const targetAgentId = requestedAgentId ?? resolveAgentIdFromSessionKey(requestedSessionKey);
      const targetAgent = state.agents.get(targetAgentId);
      if (!targetAgent) {
        scheduleNext();
        return { status: "skipped", reason: "disabled" };
      }
      try {
        const res = await runOnce({
          cfg: state.cfg,
          agentId: targetAgent.agentId,
          sentry: targetAgent.sentry,
          reason,
          sessionKey: requestedSessionKey,
          deps: { runtime: state.runtime },
        });
        if (shouldAdvanceAgentSchedule(reason, res)) {
          advanceAgentSchedule(targetAgent, now);
        }
        scheduleNext();
        return res.status === "ran"
          ? {
              status: "ran",
              durationMs: Date.now() - startedAt,
              ...(res.outsideEventsOnly ? { outsideEventsOnly: true } : {}),
            }
          : res;
      } catch (err) {
        const errMsg = formatErrorMessage(err);
        log.error(`sentry runner: targeted runOnce threw unexpectedly: ${errMsg}`, {
          error: errMsg,
        });
        if (!isOutsideScheduleExemptReason(reason)) {
          advanceAgentSchedule(targetAgent, now);
        }
        scheduleNext();
        return { status: "failed", reason: errMsg };
      }
    }

    for (const agent of state.agents.values()) {
      if (isInterval && now < agent.nextDueMs) {
        continue;
      }

      let res: SentryRunResult;
      try {
        res = await runOnce({
          cfg: state.cfg,
          agentId: agent.agentId,
          sentry: agent.sentry,
          reason,
          deps: { runtime: state.runtime },
        });
      } catch (err) {
        // If runOnce throws (e.g. during session compaction), we must still
        // advance the timer and call scheduleNext so sentrys keep firing.
        const errMsg = formatErrorMessage(err);
        log.error(`sentry runner: runOnce threw unexpectedly: ${errMsg}`, { error: errMsg });
        if (!isOutsideScheduleExemptReason(reason)) {
          advanceAgentSchedule(agent, now);
        }
        continue;
      }
      if (res.status === "skipped" && res.reason === "requests-in-flight") {
        // Do not advance the schedule — the main lane is busy and the wake
        // layer will retry shortly (DEFAULT_RETRY_MS = 1 s).  Calling
        // scheduleNext() here would register a 0 ms timer that races with
        // the wake layer's 1 s retry and wins, bypassing the cooldown.
        return res;
      }
      if (shouldAdvanceAgentSchedule(reason, res)) {
        advanceAgentSchedule(agent, now);
      }
      if (res.status === "ran") {
        ran = true;
      }
    }

    scheduleNext();
    if (ran) {
      return { status: "ran", durationMs: Date.now() - startedAt };
    }
    return { status: "skipped", reason: isInterval ? "not-due" : "disabled" };
  };

  const wakeHandler: SentryWakeHandler = async (params) =>
    run({
      reason: params.reason,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    });
  const disposeWakeHandler = setSentryWakeHandler(wakeHandler);
  updateConfig(state.cfg);

  const cleanup = () => {
    if (state.stopped) {
      return;
    }
    state.stopped = true;
    disposeWakeHandler();
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = null;
  };

  opts.abortSignal?.addEventListener("abort", cleanup, { once: true });

  return { stop: cleanup, updateConfig };
}
