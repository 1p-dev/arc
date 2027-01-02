import { readAbortReason } from "../agents/abort-reason.js";
import type { TerminalModelFailurePresentation } from "../agents/model-fallback-failure.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { isSessionRunQueued } from "../agents/pi-embedded-runner/queued-runs.js";
import { noteRunFallbackEntry, runHasFallbackEntry } from "../agents/pi-embedded-runner/run/fallback-entry-ledger.js";
import { isOperatorPassthroughSessionKey } from "../agents/policy/system-agents.js";
import type { RunStarter } from "../agents/session-end-notice.js";
import { resolveRequesterForChildSession } from "../agents/subagent-registry.js";
import { TEAMMATE_SEND_TOOL_NAME } from "../agents/tools/policy/teammate-tools.js";
import { DEFAULT_SENTRY_ACK_MAX_CHARS, stripSentryToken } from "../auto-reply/sentry.js";
import { normalizeVerboseLevel } from "../auto-reply/thinking.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { loadConfig } from "../config/config.js";
import {
  type AgentEventPayload,
  type AgentRunContext,
  getAgentRunContext,
  QUEUED_LIFECYCLE_PHASE,
} from "../infra/agent-events.js";
import { readAgentRunRefusedBeforeWork } from "../infra/agent-run-work.js";
import { resolveSentryVisibility } from "../infra/sentry-visibility.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getQueuedCommandCount } from "../process/command-queue.js";
import { getGatewayDrainCause } from "../process/command-queue.js";
import { getTurnHoldForSession, isSessionWaitingInTurnBudget } from "../process/turn-budget.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isToolsLoadContinuationInputProvenance } from "../sessions/input-provenance.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { normalizeTeamChatMessageDescriptor, type TeamChatMessageDescriptor } from "../sessions/team-chat.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags.js";
import { clearAcceptPending, peekAcceptPending, setAcceptPendingAnnouncer } from "./accept-pending.js";
import { markRunActive, markRunEnded, noteGatewayInterruptedRun } from "./active-runs.js";
import {
  AGENT_TEXT_WINDOW_MS,
  type AgentTextCoalescer,
  createAgentTextCoalescer,
  isAgentTextStream,
} from "./agent-text-coalescer.js";
import { clearAutoContinuationPending, peekAutoContinuationPending } from "./auto-continuation.js";
import { scheduleAutoTitle } from "./auto-title/titler.js";
import { FALLBACK_AGENT_ID } from "./http-utils.js";
import {
  isCardOnlyBroadcastEvent,
  isMarkedOwnerFailureAgentErrorPayload,
  isMarkedOwnerFailureRunId,
  markOwnerFailureAgentErrorPayload,
  markOwnerFailureChatErrorPayload,
  redactBroadcastEventForNonOwner,
} from "./owner-failure-visibility.js";
import { classifyRunErrorToSystemEntry } from "./system-entry-classify.js";
import { appendSystemEntry, appendSystemEntryInSessionLane, type AppendSystemEntryParams } from "./system-entry.js";
import { normalizeMalformedToolCallLifecycleData, type MalformedToolCallLifecycleData } from "./tool-call-recovery.js";

const chatLifecycleLog = createSubsystemLogger("chat-lifecycle");
import type { RunPushEvent } from "../push/run-push.js";
import { resolveSessionActivity } from "./session-activity.js";
import {
  deriveGatewaySessionLifecycleSnapshot,
  persistGatewaySessionLifecycleEvent,
  readSessionHalt,
  resolveRunStarter,
  resolveTurnSenderSession,
  sessionKeyWaitsForReset,
} from "./session-lifecycle-state.js";
import { loadSessionEntry } from "./session-utils.js";
import { formatForLog } from "./ws-log.js";

function hasCooldownResetAt(evt: AgentEventPayload): boolean {
  const value = evt.data?.cooldownResetAt;
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The key of the chat that spawned `sessionKey`, or undefined for a chat nobody spawned. */
function resolveSpawnerKey(sessionKey: string): string | undefined {
  const requester = resolveRequesterForChildSession(sessionKey)?.requesterSessionKey;
  if (requester) {
    return requester;
  }
  try {
    return leadKeyOf(loadSessionEntry(sessionKey).entry) ?? undefined;
  } catch {
    return undefined;
  }
}

const TEAM_CHAT_TOOL_NAMES = new Set([
  "teammate",
  TEAMMATE_SEND_TOOL_NAME,
  "agent_chat",
  "oc_agent_chat",
  "sessions_send",
  "oc_sessions_send",
  "teammate_message",
  "teammate_broadcast",
  // A sandboxed agent's send to the other side of a connection chat: the same
  // row a `teammate` send to that chat's key writes, so it reaches the chat live.
  "remote_send",
]);

function appendRunBoundSystemEntry(
  params: AppendSystemEntryParams,
  beforeTranscriptWrite?: () => void | Promise<void>,
): void {
  if (!beforeTranscriptWrite) {
    appendSystemEntry(params);
    return;
  }
  void appendSystemEntryInSessionLane(params, { beforeTranscriptWrite }).catch(() => {
    // The live lifecycle frame is already delivered; durable state is best-effort.
  });
}

function readTeamChatToolMessages(data: Record<string, unknown>): TeamChatMessageDescriptor[] {
  const toolName = typeof data.name === "string" ? data.name.trim().toLowerCase() : "";
  if (!TEAM_CHAT_TOOL_NAMES.has(toolName)) {
    return [];
  }

  const messages: TeamChatMessageDescriptor[] = [];
  const seen = new Set<string>();
  for (const source of [data.partialResult, data.result]) {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      continue;
    }
    const details = (source as { details?: unknown }).details;
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      continue;
    }
    const candidates = (details as { teamChatMessages?: unknown }).teamChatMessages;
    if (!Array.isArray(candidates)) {
      continue;
    }
    for (const candidate of candidates) {
      const normalized = normalizeTeamChatMessageDescriptor(candidate);
      if (!normalized) {
        continue;
      }
      const record = normalized.teamChat;
      const key = [
        record.threadId,
        record.runId ?? "",
        record.direction,
        record.fromSessionKey,
        record.toSessionKey ?? "",
        normalized.message,
      ].join("\u0000");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      messages.push(normalized);
      if (messages.length >= 8) {
        return messages;
      }
    }
  }
  return messages;
}

/**
 * What a `tools_load` actually attached, kept on the live tool frame at every
 * verbosity. Ordinary results are stripped below full verbosity, and the
 * chat's progress line wants the real tool names the moment the call returns,
 * not after the durable row lands. Same shape the UI's tools-loaded card reads.
 */
function readToolsLoadedSummary(data: Record<string, unknown>): { loaded: string[]; toolsets: string[] } | null {
  const toolName = typeof data.name === "string" ? data.name.trim().toLowerCase() : "";
  if (toolName !== "tools_load") {
    return null;
  }
  for (const source of [data.result, data.partialResult]) {
    const record = readToolResultRecord(source);
    if (!record || record.status !== "ok") {
      continue;
    }
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    return { loaded: strings(record.loaded), toolsets: strings(record.toolsets) };
  }
  return null;
}

/** A tool result as its JSON object, whether it arrived parsed or as text. */
function readToolResultRecord(source: unknown): Record<string, unknown> | null {
  if (typeof source === "string") {
    try {
      const parsed: unknown = JSON.parse(source);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const record = source as Record<string, unknown>;
    // Pi wraps a tool's JSON as a text content block.
    const content = record.content;
    if (Array.isArray(content) && record.status === undefined) {
      const text = content.find(
        (block): block is { type: "text"; text: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      );
      return text ? readToolResultRecord(text.text) : null;
    }
    return record;
  }
  return null;
}

function resolveSentryAckMaxChars(): number {
  try {
    const cfg = loadConfig();
    return Math.max(0, cfg.agents?.defaults?.sentry?.ackMaxChars ?? DEFAULT_SENTRY_ACK_MAX_CHARS);
  } catch {
    return DEFAULT_SENTRY_ACK_MAX_CHARS;
  }
}

function resolveHeartbeatContext(runId: string, sourceRunId?: string) {
  const primary = getAgentRunContext(runId);
  if (primary?.isSentry) {
    return primary;
  }
  if (sourceRunId && sourceRunId !== runId) {
    const source = getAgentRunContext(sourceRunId);
    if (source?.isSentry) {
      return source;
    }
  }
  return primary;
}

/**
 * Check if sentry ACK/noise should be hidden from interactive chat surfaces.
 */
function shouldHideHeartbeatChatOutput(runId: string, sourceRunId?: string): boolean {
  const runContext = resolveHeartbeatContext(runId, sourceRunId);
  if (!runContext?.isSentry) {
    return false;
  }

  try {
    const cfg = loadConfig();
    const visibility = resolveSentryVisibility({ cfg, channel: "webchat" });
    return !visibility.showOk;
  } catch {
    // Default to suppressing if we can't load config
    return true;
  }
}

function normalizeHeartbeatChatFinalText(params: { runId: string; sourceRunId?: string; text: string }): {
  suppress: boolean;
  text: string;
} {
  if (!shouldHideHeartbeatChatOutput(params.runId, params.sourceRunId)) {
    return { suppress: false, text: params.text };
  }

  const stripped = stripSentryToken(params.text, {
    mode: "sentry",
    maxAckChars: resolveSentryAckMaxChars(),
  });
  if (!stripped.didStrip) {
    return { suppress: false, text: params.text };
  }
  if (stripped.shouldSkip) {
    return { suppress: true, text: "" };
  }
  return { suppress: false, text: stripped.text };
}

function isSilentReplyLeadFragment(text: string): boolean {
  const normalized = text.trim().toUpperCase();
  if (!normalized) {
    return false;
  }
  if (!/^[A-Z_]+$/.test(normalized)) {
    return false;
  }
  if (normalized === SILENT_REPLY_TOKEN) {
    return false;
  }
  return SILENT_REPLY_TOKEN.startsWith(normalized);
}

function isSilentReplyTruncatedToken(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("NO_") || trimmed.length >= SILENT_REPLY_TOKEN.length) {
    return false;
  }
  return SILENT_REPLY_TOKEN.startsWith(trimmed);
}

function appendUniqueSuffix(base: string, suffix: string): string {
  if (!suffix) {
    return base;
  }
  if (!base) {
    return suffix;
  }
  if (base.endsWith(suffix)) {
    return base;
  }
  const maxOverlap = Math.min(base.length, suffix.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (base.slice(-overlap) === suffix.slice(0, overlap)) {
      return base + suffix.slice(overlap);
    }
  }
  return base + suffix;
}

function resolveMergedAssistantText(params: { previousText: string; nextText: string; nextDelta: string }) {
  const { previousText, nextText, nextDelta } = params;
  if (nextText && previousText) {
    if (nextText.startsWith(previousText)) {
      return nextText;
    }
    if (previousText.startsWith(nextText) && !nextDelta) {
      return previousText;
    }
  }
  if (nextDelta) {
    return appendUniqueSuffix(previousText, nextDelta);
  }
  if (nextText) {
    return nextText;
  }
  return previousText;
}

export type ChatRunEntry = {
  sessionKey: string;
  clientRunId: string;
};

export type ChatRunRegistry = {
  add: (sessionId: string, entry: ChatRunEntry) => void;
  peek: (sessionId: string) => ChatRunEntry | undefined;
  shift: (sessionId: string) => ChatRunEntry | undefined;
  remove: (sessionId: string, clientRunId: string, sessionKey?: string) => ChatRunEntry | undefined;
  clear: () => void;
};

export function createChatRunRegistry(): ChatRunRegistry {
  const chatRunSessions = new Map<string, ChatRunEntry[]>();

  const add = (sessionId: string, entry: ChatRunEntry) => {
    const queue = chatRunSessions.get(sessionId);
    if (queue) {
      queue.push(entry);
    } else {
      chatRunSessions.set(sessionId, [entry]);
    }
  };

  const peek = (sessionId: string) => chatRunSessions.get(sessionId)?.[0];

  const shift = (sessionId: string) => {
    const queue = chatRunSessions.get(sessionId);
    if (!queue || queue.length === 0) {
      return undefined;
    }
    const entry = queue.shift();
    if (!queue.length) {
      chatRunSessions.delete(sessionId);
    }
    return entry;
  };

  const remove = (sessionId: string, clientRunId: string, sessionKey?: string) => {
    const queue = chatRunSessions.get(sessionId);
    if (!queue || queue.length === 0) {
      return undefined;
    }
    const idx = queue.findIndex(
      (entry) => entry.clientRunId === clientRunId && (sessionKey ? entry.sessionKey === sessionKey : true),
    );
    if (idx < 0) {
      return undefined;
    }
    const [entry] = queue.splice(idx, 1);
    if (!queue.length) {
      chatRunSessions.delete(sessionId);
    }
    return entry;
  };

  const clear = () => {
    chatRunSessions.clear();
  };

  return { add, peek, shift, remove, clear };
}

export type ChatRunState = {
  registry: ChatRunRegistry;
  buffers: Map<string, string>;
  deltaSentAt: Map<string, number>;
  /** Length of text at the time of the last broadcast, used to avoid duplicate flushes. */
  deltaLastBroadcastLen: Map<string, number>;
  abortedRuns: Map<string, number>;
  clear: () => void;
};

export function createChatRunState(): ChatRunState {
  const registry = createChatRunRegistry();
  const buffers = new Map<string, string>();
  const deltaSentAt = new Map<string, number>();
  const deltaLastBroadcastLen = new Map<string, number>();
  const abortedRuns = new Map<string, number>();

  const clear = () => {
    registry.clear();
    buffers.clear();
    deltaSentAt.clear();
    deltaLastBroadcastLen.clear();
    abortedRuns.clear();
  };

  return {
    registry,
    buffers,
    deltaSentAt,
    deltaLastBroadcastLen,
    abortedRuns,
    clear,
  };
}

export type ToolEventRecipientRegistry = {
  add: (runId: string, connId: string) => void;
  get: (runId: string) => ReadonlySet<string> | undefined;
  markFinal: (runId: string) => void;
};

export type SessionEventSubscriberRegistry = {
  subscribe: (connId: string) => void;
  unsubscribe: (connId: string) => void;
  getAll: () => ReadonlySet<string>;
  clear: () => void;
};

export type SessionMessageSubscribeOptions = {
  /** The subscription is of a window that shows one item of the chat, a card or a to-do list, and not the chat. */
  itemWindow?: boolean;
};

export type SessionMessageSubscriberRegistry = {
  subscribe: (connId: string, sessionKey: string, options?: SessionMessageSubscribeOptions) => boolean;
  unsubscribe: (connId: string, sessionKey: string) => void;
  unsubscribeAll: (connId: string) => void;
  /** Every connection that gets the chat's messages, an item's window among them. */
  get: (sessionKey: string) => ReadonlySet<string>;
  /**
   * The connections that show, or showed, one item of the chat and never the chat itself. One stays here after it
   * unsubscribes, until it disconnects: a turn that it began may still be running, and it was not reading the chat then.
   */
  getItemWindows: (sessionKey: string) => ReadonlySet<string>;
  clear: () => void;
};

type ToolRecipientEntry = {
  connIds: Set<string>;
  updatedAt: number;
  finalizedAt?: number;
};

const TOOL_EVENT_RECIPIENT_TTL_MS = 10 * 60 * 1000;
const TOOL_EVENT_RECIPIENT_FINAL_GRACE_MS = 30 * 1000;

export function createSessionEventSubscriberRegistry(): SessionEventSubscriberRegistry {
  const connIds = new Set<string>();
  const empty = new Set<string>();

  return {
    subscribe: (connId: string) => {
      const normalized = connId.trim();
      if (!normalized) {
        return;
      }
      connIds.add(normalized);
    },
    unsubscribe: (connId: string) => {
      const normalized = connId.trim();
      if (!normalized) {
        return;
      }
      connIds.delete(normalized);
    },
    getAll: () => (connIds.size > 0 ? connIds : empty),
    clear: () => {
      connIds.clear();
    },
  };
}

export function createSessionMessageSubscriberRegistry(): SessionMessageSubscriberRegistry {
  const sessionToConnIds = new Map<string, Set<string>>();
  const connToSessionKeys = new Map<string, Set<string>>();
  // Kept apart from `sessionToConnIds` so that everything that delivers messages goes on reading one set.
  const sessionToItemWindows = new Map<string, Set<string>>();
  const empty = new Set<string>();

  const normalizeConnId = (value: string): string => value.trim();

  const removeItemWindow = (connId: string, sessionKey: string): void => {
    const windows = sessionToItemWindows.get(sessionKey);
    if (windows?.delete(connId) && windows.size === 0) {
      sessionToItemWindows.delete(sessionKey);
    }
  };

  return {
    subscribe: (connId: string, sessionKey: string, options?: SessionMessageSubscribeOptions) => {
      const normalizedConnId = normalizeConnId(connId);
      const normalizedSessionKey = normalizeSessionKey(sessionKey);
      if (!normalizedConnId || !normalizedSessionKey) {
        return false;
      }
      const connIds = sessionToConnIds.get(normalizedSessionKey) ?? new Set<string>();
      const added = !connIds.has(normalizedConnId);
      connIds.add(normalizedConnId);
      sessionToConnIds.set(normalizedSessionKey, connIds);
      // The mark can only make a new subscription count for less. A connection that has the chat itself open keeps
      // counting as its reader whatever it subscribes to after that, and an item's window that opens the chat becomes one.
      if (options?.itemWindow !== true) {
        removeItemWindow(normalizedConnId, normalizedSessionKey);
      } else if (added) {
        const windows = sessionToItemWindows.get(normalizedSessionKey) ?? new Set<string>();
        windows.add(normalizedConnId);
        sessionToItemWindows.set(normalizedSessionKey, windows);
      }

      const sessionKeys = connToSessionKeys.get(normalizedConnId) ?? new Set<string>();
      sessionKeys.add(normalizedSessionKey);
      connToSessionKeys.set(normalizedConnId, sessionKeys);
      return added;
    },
    unsubscribe: (connId: string, sessionKey: string) => {
      const normalizedConnId = normalizeConnId(connId);
      const normalizedSessionKey = normalizeSessionKey(sessionKey);
      if (!normalizedConnId || !normalizedSessionKey) {
        return;
      }
      const connIds = sessionToConnIds.get(normalizedSessionKey);
      if (connIds) {
        connIds.delete(normalizedConnId);
        if (connIds.size === 0) {
          sessionToConnIds.delete(normalizedSessionKey);
        }
      }
      const sessionKeys = connToSessionKeys.get(normalizedConnId);
      if (sessionKeys) {
        sessionKeys.delete(normalizedSessionKey);
        if (sessionKeys.size === 0) {
          connToSessionKeys.delete(normalizedConnId);
        }
      }
    },
    unsubscribeAll: (connId: string) => {
      const normalizedConnId = normalizeConnId(connId);
      if (!normalizedConnId) {
        return;
      }
      for (const sessionKey of sessionToItemWindows.keys()) {
        removeItemWindow(normalizedConnId, sessionKey);
      }
      const sessionKeys = connToSessionKeys.get(normalizedConnId);
      if (!sessionKeys) {
        return;
      }
      for (const sessionKey of sessionKeys) {
        const connIds = sessionToConnIds.get(sessionKey);
        if (!connIds) {
          continue;
        }
        connIds.delete(normalizedConnId);
        if (connIds.size === 0) {
          sessionToConnIds.delete(sessionKey);
        }
      }
      connToSessionKeys.delete(normalizedConnId);
    },
    get: (sessionKey: string) => {
      const normalizedSessionKey = normalizeSessionKey(sessionKey);
      if (!normalizedSessionKey) {
        return empty;
      }
      return sessionToConnIds.get(normalizedSessionKey) ?? empty;
    },
    getItemWindows: (sessionKey: string) => {
      const normalizedSessionKey = normalizeSessionKey(sessionKey);
      return (normalizedSessionKey && sessionToItemWindows.get(normalizedSessionKey)) || empty;
    },
    clear: () => {
      sessionToConnIds.clear();
      sessionToItemWindows.clear();
      connToSessionKeys.clear();
    },
  };
}

export function createToolEventRecipientRegistry(): ToolEventRecipientRegistry {
  const recipients = new Map<string, ToolRecipientEntry>();

  const prune = () => {
    if (recipients.size === 0) {
      return;
    }
    const now = Date.now();
    for (const [runId, entry] of recipients) {
      const cutoff = entry.finalizedAt
        ? entry.finalizedAt + TOOL_EVENT_RECIPIENT_FINAL_GRACE_MS
        : entry.updatedAt + TOOL_EVENT_RECIPIENT_TTL_MS;
      if (now >= cutoff) {
        recipients.delete(runId);
      }
    }
  };

  const add = (runId: string, connId: string) => {
    if (!runId || !connId) {
      return;
    }
    const now = Date.now();
    const existing = recipients.get(runId);
    if (existing) {
      existing.connIds.add(connId);
      existing.updatedAt = now;
    } else {
      recipients.set(runId, {
        connIds: new Set([connId]),
        updatedAt: now,
      });
    }
    prune();
  };

  const get = (runId: string) => {
    const entry = recipients.get(runId);
    if (!entry) {
      return undefined;
    }
    entry.updatedAt = Date.now();
    prune();
    return entry.connIds;
  };

  const markFinal = (runId: string) => {
    const entry = recipients.get(runId);
    if (!entry) {
      return;
    }
    entry.finalizedAt = Date.now();
    prune();
  };

  return { add, get, markFinal };
}

export type ChatEventBroadcast = (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;

export type NodeSendToSession = (sessionKey: string, event: string, payload: unknown) => void;

export type AgentEventHandlerOptions = {
  broadcast: ChatEventBroadcast;
  broadcastToConnIds: (
    event: string,
    payload: unknown,
    connIds: ReadonlySet<string>,
    opts?: { dropIfSlow?: boolean },
  ) => void;
  nodeSendToSession: NodeSendToSession;
  agentRunSeq: Map<string, number>;
  chatRunState: ChatRunState;
  resolveSessionKeyForRun: (runId: string) => string | undefined;
  clearAgentRunContext: (runId: string) => void;
  toolEventRecipients: ToolEventRecipientRegistry;
  sessionEventSubscribers: SessionEventSubscriberRegistry;
  /**
   * The gateway's text coalescer, shared with the transcript listener so a
   * session.message row can flush the session's held text ahead of itself.
   * A handler made without one keeps its own.
   */
  agentTextCoalescer?: AgentTextCoalescer;
  onTeamChatTerminalFailure?: (failure: {
    runId: string;
    outcome: "error" | "aborted" | "timeout";
    runContext: AgentRunContext | undefined;
  }) => void;
  onMalformedToolCallFailure?: (failure: {
    runId: string;
    sessionKey: string;
    malformedToolCall: MalformedToolCallLifecycleData;
    runContext: AgentRunContext | undefined;
  }) => boolean;
  /**
   * A reply finished with text a person can read: the `final` chat event went
   * out with a message. The phone notifications listen here (`push/service.ts`).
   * It is called after the broadcast and must return at once: nothing on this
   * path waits for whoever listens, and a listener that throws is logged and
   * costs the reply nothing.
   */
  onChatReplyFinal?: (reply: {
    sessionKey: string;
    runId: string;
    text: string;
    aborted: boolean;
    initiatorConnId?: string;
  }) => void;
  /**
   * A chat's run started, started a tool, wrote more of its reply, or ended:
   * the run status on a phone whose app is not running (`push/run-push.ts`).
   * Same rules as `onChatReplyFinal`: called after the frames went, returns
   * at once, and a listener that throws costs the run nothing.
   */
  onRunProgress?: (event: RunPushEvent) => void;
};

export function createAgentEventHandler({
  broadcast,
  broadcastToConnIds,
  nodeSendToSession,
  agentRunSeq,
  chatRunState,
  resolveSessionKeyForRun,
  clearAgentRunContext,
  toolEventRecipients,
  sessionEventSubscribers,
  agentTextCoalescer = createAgentTextCoalescer(),
  onTeamChatTerminalFailure,
  onMalformedToolCallFailure,
  onChatReplyFinal,
  onRunProgress,
}: AgentEventHandlerOptions) {
  const tellRunProgress = (event: RunPushEvent) => {
    if (!onRunProgress) {
      return;
    }
    try {
      onRunProgress(event);
    } catch (err) {
      chatLifecycleLog.warn(`run-progress listener threw: runId=${event.runId} error=${formatForLog(err)}`);
    }
  };
  const lifecycleSnapshots = new Map<string, ReturnType<typeof deriveGatewaySessionLifecycleSnapshot>>();
  // One coalescer per gateway (agentTextCoalescer above). Its state is per run
  // and is dropped at the run's terminal frame, or one idle window after the
  // last chunk of a run that never sends one.

  // A turn waits for this session: behind its own running turn on the session
  // lane, or on a busy global lane (a run records that itself, queued-runs.ts),
  // so a turn waiting on `main` reads as queued rather than idle.
  const hasQueuedTurn = (sessionKey: string) =>
    getQueuedCommandCount(resolveSessionLane(sessionKey)) > 0 ||
    isSessionRunQueued({ sessionKey }) ||
    isSessionWaitingInTurnBudget(sessionKey);

  // An inbound channel message marks its session the moment it is accepted,
  // before its files are read or its voice note transcribed, and the web chat
  // hears of it here, through the same `sessions.changed` frame and session
  // activity a run's lifecycle sends: "accepted" shows the session working
  // (the queued state the chat already treats as active), "settled" -- only
  // when no run took the marker over -- ends it like a run end with no run.
  setAcceptPendingAnnouncer(({ sessionKey, runId, phase }) => {
    const connIds = sessionEventSubscribers.getAll();
    if (connIds.size === 0) {
      return;
    }
    const runningSnapshot = lifecycleSnapshots.get(sessionKey);
    const queuedRunPending = hasQueuedTurn(sessionKey);
    const acceptPending = phase === "accepted" ? runId : null;
    const busy = Boolean(runningSnapshot) || queuedRunPending || Boolean(acceptPending);
    // A run already going on the session (its lifecycle snapshot is open)
    // keeps the session busy: a settled message that was queued behind it must
    // not read as the end of that run.
    const sessionActivity = resolveSessionActivity({
      sessionKey,
      queuedRunPending: queuedRunPending || Boolean(runningSnapshot),
      acceptPending,
      status: busy ? "running" : null,
    });
    broadcastToConnIds(
      "sessions.changed",
      {
        sessionKey,
        phase: phase === "accepted" ? "accepted" : "end",
        runId,
        ts: Date.now(),
        status: busy ? "running" : null,
        activeRunId: null,
        queuedRunPending,
        sessionActivity,
      },
      connIds,
      { dropIfSlow: true },
    );
  });

  const buildSessionEventSnapshot = (sessionKey: string, evt: AgentEventPayload, heldOutage = false) => {
    const phase = evt?.stream === "lifecycle" && typeof evt.data?.phase === "string" ? evt.data.phase : undefined;
    const previous = lifecycleSnapshots.get(sessionKey);
    // A halt on the row makes an error from the run it cut read as a stop. Read
    // only for an error: a run's end says how it was cut itself.
    const halt = phase === "error" ? readSessionHalt(sessionKey) : undefined;
    const lifecyclePatch = deriveGatewaySessionLifecycleSnapshot({
      session: previous ?? (halt ? { startedAt: halt.startedAt } : undefined),
      event: evt,
      ...(halt ? { haltedAt: halt.haltedAt } : {}),
      waitsForReset: phase === "error" && hasCooldownResetAt(evt) && sessionKeyWaitsForReset(sessionKey),
      ...(heldOutage ? { heldOutage: true } : {}),
    });
    const snapshotSource = { ...previous, ...lifecyclePatch };
    if (phase === "start") {
      lifecycleSnapshots.set(sessionKey, snapshotSource);
    } else if (phase === "end" || phase === "error") {
      lifecycleSnapshots.delete(sessionKey);
    }
    const activeRunId = phase === "start" ? evt?.runId : undefined;
    const queuedRunPending = hasQueuedTurn(sessionKey);
    // Force null on end/error so an end snapshot can never be re-activated by a
    // still-present accept marker (the marker is also cleared below before the
    // broadcast; this is a second guard against future reordering).
    const acceptPending =
      activeRunId || queuedRunPending || phase === "end" || phase === "error"
        ? null
        : (peekAcceptPending(sessionKey)?.runId ?? null);
    const autoContinuationPending =
      activeRunId || queuedRunPending || acceptPending ? null : peekAutoContinuationPending(sessionKey);
    const status =
      activeRunId || queuedRunPending || acceptPending
        ? "running"
        : snapshotSource.status === "running"
          ? null
          : snapshotSource.status;
    const sessionActivity = resolveSessionActivity({
      sessionKey,
      activeRunId,
      queuedRunPending,
      acceptPending,
      autoContinuationPending,
      status,
      hold: getTurnHoldForSession(sessionKey) ?? null,
    });
    return {
      session: snapshotSource,
      status,
      activeRunId: activeRunId ?? null,
      queuedRunPending,
      autoContinuationPending,
      sessionActivity,
      startedAt: snapshotSource.startedAt,
      endedAt: snapshotSource.endedAt,
      runtimeMs: snapshotSource.runtimeMs,
      updatedAt: snapshotSource.updatedAt,
      abortedLastRun: snapshotSource.abortedLastRun,
    };
  };

  const deferLifecycleDurability = (params: {
    event: AgentEventPayload;
    runId: string;
    sessionKey?: string;
    terminal: boolean;
    /**
     * A run the shutdown drain aborted keeps its marker, so the next start
     * reads it and resumes the run, unless it is more than a day old (#813).
     */
    keepMarker?: boolean;
    /** The session whose message started this run; a halted session's own manager lifts its halt. */
    turnFrom?: string;
    /** When that message was queued, if the input queue started the run: a halt newer than it stands. */
    queuedAt?: number;
    /** Who started the run that ended, for its manager's notice of the end. */
    startedBy?: RunStarter;
    heldOutage?: boolean;
  }) => {
    // Clearing the active-run marker is SYNCHRONOUS. A stop or restart exits
    // before a deferred callback runs, so a marker cleared there survives into
    // the next boot, where the sweep reads it as an interrupted run: a turn
    // that finished cleanly seconds before a stop is then reported as cut
    // short, and the recovery text tells the model to resume work that is
    // already done (#549). markRunActive is already synchronous a few hundred
    // lines below, so this only restores the symmetry the marker needs.
    //
    // The session-lifecycle persistence stays deferred: keeping that off the
    // event path is what the deferral was added for, and it is a bounded
    // write rather than a marker the next boot reasons from.
    if (params.terminal && !params.keepMarker) {
      markRunEnded({ runId: params.runId });
    }
    setImmediate(() => {
      if (params.sessionKey) {
        void persistGatewaySessionLifecycleEvent({
          sessionKey: params.sessionKey,
          event: params.event,
          ...(params.turnFrom ? { turnFrom: params.turnFrom } : {}),
          ...(params.queuedAt !== undefined ? { queuedAt: params.queuedAt } : {}),
          ...(params.startedBy ? { startedBy: params.startedBy } : {}),
          ...(params.heldOutage ? { heldOutage: true } : {}),
        }).catch(() => undefined);
      }
    });
  };

  const emitChatDelta = (
    sessionKey: string,
    clientRunId: string,
    sourceRunId: string,
    seq: number,
    text: string,
    delta?: unknown,
  ) => {
    const cleanedText = stripInlineDirectiveTagsForDisplay(text).text;
    const cleanedDelta = typeof delta === "string" ? stripInlineDirectiveTagsForDisplay(delta).text : "";
    const previousText = chatRunState.buffers.get(clientRunId) ?? "";
    const mergedText = resolveMergedAssistantText({
      previousText,
      nextText: cleanedText,
      nextDelta: cleanedDelta,
    });
    if (!mergedText) {
      return;
    }
    chatRunState.buffers.set(clientRunId, mergedText);
    if (isSilentReplyText(mergedText, SILENT_REPLY_TOKEN)) {
      return;
    }
    if (isSilentReplyLeadFragment(mergedText)) {
      return;
    }
    if (shouldHideHeartbeatChatOutput(clientRunId, sourceRunId)) {
      return;
    }
    const now = Date.now();
    const last = chatRunState.deltaSentAt.get(clientRunId) ?? 0;
    // The same window the `agent` text streams are coalesced on, so a client
    // reading either path sees text arrive at one cadence.
    if (now - last < AGENT_TEXT_WINDOW_MS) {
      return;
    }
    chatRunState.deltaSentAt.set(clientRunId, now);
    chatRunState.deltaLastBroadcastLen.set(clientRunId, mergedText.length);
    const payload = {
      runId: clientRunId,
      sessionKey,
      seq,
      state: "delta" as const,
      message: {
        role: "assistant",
        content: [{ type: "text", text: mergedText }],
        timestamp: now,
      },
    };
    broadcast("chat", payload, { dropIfSlow: true });
    nodeSendToSession(sessionKey, "chat", payload);
  };

  const resolveBufferedChatTextState = (clientRunId: string, sourceRunId: string) => {
    const bufferedText = stripInlineDirectiveTagsForDisplay(chatRunState.buffers.get(clientRunId) ?? "").text.trim();
    const normalizedHeartbeatText = normalizeHeartbeatChatFinalText({
      runId: clientRunId,
      sourceRunId,
      text: bufferedText,
    });
    const text = normalizedHeartbeatText.text.trim();
    const isSilent = isSilentReplyText(text, SILENT_REPLY_TOKEN) || isSilentReplyTruncatedToken(text);
    const shouldSuppressSilent = normalizedHeartbeatText.suppress || isSilent;
    return { text, shouldSuppressSilent };
  };

  const flushBufferedChatDeltaIfNeeded = (
    sessionKey: string,
    clientRunId: string,
    sourceRunId: string,
    seq: number,
  ) => {
    const { text, shouldSuppressSilent } = resolveBufferedChatTextState(clientRunId, sourceRunId);
    const shouldSuppressSilentLeadFragment = isSilentReplyLeadFragment(text);
    const shouldSuppressHeartbeatStreaming = shouldHideHeartbeatChatOutput(clientRunId, sourceRunId);
    if (!text || shouldSuppressSilent || shouldSuppressSilentLeadFragment || shouldSuppressHeartbeatStreaming) {
      return;
    }

    const lastBroadcastLen = chatRunState.deltaLastBroadcastLen.get(clientRunId) ?? 0;
    if (text.length <= lastBroadcastLen) {
      return;
    }

    const now = Date.now();
    const flushPayload = {
      runId: clientRunId,
      sessionKey,
      seq,
      state: "delta" as const,
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: now,
      },
    };
    broadcast("chat", flushPayload, { dropIfSlow: true });
    nodeSendToSession(sessionKey, "chat", flushPayload);
    chatRunState.deltaLastBroadcastLen.set(clientRunId, text.length);
    chatRunState.deltaSentAt.set(clientRunId, now);
  };

  const emitChatFinal = (
    sessionKey: string,
    clientRunId: string,
    sourceRunId: string,
    seq: number,
    jobState: "done" | "error",
    error?: unknown,
    stopReason?: string,
    suppressDurableError = false,
    terminalData?: Record<string, unknown>,
    beforeTranscriptWrite?: () => void | Promise<void>,
  ) => {
    const { text, shouldSuppressSilent } = resolveBufferedChatTextState(clientRunId, sourceRunId);
    // Flush any throttled delta so streaming clients receive the complete text
    // before the final event. The 150 ms throttle in emitChatDelta may have
    // suppressed the most recent chunk, leaving the client with stale text.
    // Only flush if the buffer has grown since the last broadcast to avoid duplicates.
    flushBufferedChatDeltaIfNeeded(sessionKey, clientRunId, sourceRunId, seq);
    chatRunState.deltaLastBroadcastLen.delete(clientRunId);
    chatRunState.buffers.delete(clientRunId);
    chatRunState.deltaSentAt.delete(clientRunId);
    if (jobState === "done" || readAgentRunRefusedBeforeWork(sourceRunId)?.held) {
      const payload = {
        runId: clientRunId,
        sessionKey,
        seq,
        state: "final" as const,
        ...(stopReason && { stopReason }),
        message:
          text && !shouldSuppressSilent
            ? {
                role: "assistant",
                content: [{ type: "text", text }],
                timestamp: Date.now(),
              }
            : undefined,
      };
      broadcast("chat", payload);
      nodeSendToSession(sessionKey, "chat", payload);
      if (sessionKey && text && !shouldSuppressSilent) {
        // A live realtime call on this chat hears the reply as an update (voice/realtime-update.ts).
        void import("../voice/realtime-update.js")
          .then(({ handOnRunReplyToCall }) => handOnRunReplyToCall({ sessionKey, runId: clientRunId, text }))
          .catch(() => undefined);
        if (onChatReplyFinal) {
          try {
            const initiatorConnId =
              getAgentRunContext(sourceRunId)?.initiatorConnId ?? getAgentRunContext(clientRunId)?.initiatorConnId;
            // A run a shutdown cut takes this branch too, and says so on its terminal frame.
            onChatReplyFinal({
              sessionKey,
              runId: clientRunId,
              text,
              aborted: terminalData?.aborted === true,
              ...(initiatorConnId ? { initiatorConnId } : {}),
            });
          } catch (err) {
            // The reply is already delivered; a listener's fault is not this path's, but it is said.
            chatLifecycleLog.warn(
              `reply-final listener threw: runId=${clientRunId} sessionKey=${sessionKey} error=${formatForLog(err)}`,
            );
          }
        }
      }
      return;
    }
    const errorMessage = error ? formatForLog(error) : undefined;
    const hasOwnerOnlyError =
      Boolean(terminalData?.modelFailure && typeof terminalData.modelFailure === "object") ||
      isMarkedOwnerFailureAgentErrorPayload(terminalData) ||
      isMarkedOwnerFailureRunId(sourceRunId) ||
      isMarkedOwnerFailureRunId(clientRunId) ||
      getAgentRunContext(sourceRunId)?.inputSystemEntry?.type === "gateway-restart" ||
      getAgentRunContext(clientRunId)?.inputSystemEntry?.type === "gateway-restart";
    const payload = {
      runId: clientRunId,
      sessionKey,
      seq,
      state: "error" as const,
      errorMessage,
    };
    if (hasOwnerOnlyError) {
      markOwnerFailureChatErrorPayload(payload);
    }
    broadcast("chat", payload);
    nodeSendToSession(
      sessionKey,
      "chat",
      hasOwnerOnlyError ? { ...payload, errorMessage: CONTACT_FAILURE_TEXT } : payload,
    );
    // Persist the run failure as a durable, in-line system entry (errors stop
    // vanishing on reload; the model can see them next turn). This is the real
    // run-error path (the run resolves with an error result rather than throwing,
    // so the chat.send .catch never fires). Idempotent per run + best-effort.
    // Even a detail-less failure is persisted (as `run-incomplete`) so the UI no
    // longer has to float a client-only "that response didn't finish" placeholder.
    if (sessionKey && !suppressDurableError) {
      try {
        const classified = classifyRunErrorToSystemEntry(errorMessage, {
          rawError: typeof terminalData?.rawError === "string" ? terminalData.rawError : undefined,
          modelFailure:
            terminalData?.modelFailure && typeof terminalData.modelFailure === "object"
              ? (terminalData.modelFailure as TerminalModelFailurePresentation)
              : undefined,
        });
        appendRunBoundSystemEntry(
          {
            sessionKey,
            type: classified.type,
            severity: classified.severity,
            text: classified.text,
            rollupKey: classified.rollupKey,
            data: { ...classified.data, runId: clientRunId },
            idempotencyKey: `${clientRunId}:system-error`,
          },
          beforeTranscriptWrite,
        );
      } catch {
        // live error frame already delivered; durable record is best-effort
      }
    }
  };

  const resolveToolVerboseLevel = (runId: string, sessionKey?: string) => {
    const runContext = getAgentRunContext(runId);
    const runVerbose = normalizeVerboseLevel(runContext?.verboseLevel);
    if (runVerbose) {
      return runVerbose;
    }
    if (!sessionKey) {
      return "off";
    }
    try {
      const { cfg, entry } = loadSessionEntry(sessionKey);
      const sessionVerbose = normalizeVerboseLevel(entry?.verboseLevel);
      if (sessionVerbose) {
        return sessionVerbose;
      }
      const defaultVerbose = normalizeVerboseLevel(cfg.agents?.defaults?.verboseDefault);
      return defaultVerbose ?? "off";
    } catch {
      return "off";
    }
  };

  return (evt: AgentEventPayload) => {
    const chatLink = chatRunState.registry.peek(evt.runId);
    const eventSessionKey = typeof evt.sessionKey === "string" && evt.sessionKey.trim() ? evt.sessionKey : undefined;
    const runContext = getAgentRunContext(evt.runId);
    if (
      runContext?.inputSystemEntry?.type === "post-compaction-check" ||
      runContext?.inputSystemEntry?.type === "pre-compaction-check"
    ) {
      // Internal check sub-run ahead of message delivery or operator compaction:
      // never emit chat/agent/session frames, lifecycle durability patches,
      // Live arc / journal events, manager end notices, or auto-title. The
      // caller owns clearAgentRunContext(checkRunId).
      const phase = evt.stream === "lifecycle" && typeof evt.data?.phase === "string" ? evt.data.phase : null;
      if (phase === "end" || phase === "error") {
        agentRunSeq.delete(evt.runId);
        toolEventRecipients.markFinal(evt.runId);
      }
      return;
    }
    const sessionKey =
      chatLink?.sessionKey ?? eventSessionKey ?? runContext?.sessionKey ?? resolveSessionKeyForRun(evt.runId);
    // Passthrough runs are infrastructure, not conversations: Fold's file
    // summaries and the OpenAI-compatible surface run through that agent, the
    // sessions list hides its keys, and no chat client is looking at them.
    // Nothing about them goes to operator sockets. Without this, one tenant
    // reindex put every summary's assistant deltas on the user's websocket
    // (2026-08-21); the control-UI visibility flag below stays the rule for
    // channel runs, whose agent frames the active-conversations view still uses.
    const isPassthroughRun = Boolean(sessionKey) && resolveAgentIdFromSessionKey(sessionKey) === FALLBACK_AGENT_ID;
    // The operator's own passthrough chat (the `aa` scope the chat UI mints) is
    // a chat: it is listed, it is opened, and its lifecycle belongs on the
    // session-event sockets. It is NOT carved out of the three rules above and
    // below that use isPassthroughRun -- the control-UI flag, the seq-gap notice
    // and the global `agent` stream. Those are about a bare relay having no
    // control surface and about assistant deltas going to every socket, which
    // is true of an operator's relay too.
    const isInternalPassthroughRun = isPassthroughRun && !isOperatorPassthroughSessionKey(sessionKey ?? "");
    const isControlUiVisible = (runContext?.isControlUiVisible ?? true) && !isPassthroughRun;
    const clientRunId = chatLink?.clientRunId ?? evt.runId;
    const eventRunId = chatLink?.clientRunId ?? evt.runId;
    const eventForClients = chatLink ? { ...evt, runId: eventRunId } : evt;
    const isAborted = chatRunState.abortedRuns.has(clientRunId) || chatRunState.abortedRuns.has(evt.runId);
    // `isAborted` means a CHAT CLIENT pressed stop: it reads the runtime's own
    // abort-marker set. A shutdown tears the run down through
    // abortEmbeddedPiRun, which never touches that set, so a turn the instance
    // took away arrives with isAborted false and the event's own flag true --
    // and takes the ordinary finalise branch, not the aborted one. Measured on
    // mai: the run recorded `aborted=true` while the chat-lifecycle line
    // printed no `aborted=true` at all, and no entry was written (#546).
    const runWasAborted = isAborted || evt.data?.aborted === true;
    // Include sessionKey so Control UI can filter tool streams per session.
    const agentPayload = sessionKey ? { ...eventForClients, sessionKey } : eventForClients;
    const isRestartResumeError =
      evt.stream === "lifecycle" &&
      evt.data?.phase === "error" &&
      (runContext?.inputSystemEntry?.type === "gateway-restart" ||
        isMarkedOwnerFailureAgentErrorPayload(evt.data) ||
        isMarkedOwnerFailureRunId(evt.runId) ||
        isMarkedOwnerFailureRunId(clientRunId));
    if (isRestartResumeError) {
      markOwnerFailureAgentErrorPayload(agentPayload);
      if (evt.data) {
        markOwnerFailureAgentErrorPayload(evt.data);
      }
    }
    const last = agentRunSeq.get(evt.runId) ?? 0;
    const isToolEvent = evt.stream === "tool";
    const isTextStreamEvent = isAgentTextStream(evt.stream);
    // Order per run is sacred. Anything that is NOT a coalesced text frame --
    // a tool frame, any lifecycle phase, an error, the seq-gap notice below --
    // goes out behind the text that preceded it, so a client never renders a
    // tool card above the text that introduced it.
    if (!isTextStreamEvent) {
      // Held text is keyed by the run id on the FRAME, which for a chat-linked
      // run is the client's id, not the runner's. Flushing the runner's id
      // alone found nothing on every real chat and let the tool card out ahead
      // of the text that introduced it. Both are flushed: a run can also gain
      // its link after its first chunks.
      agentTextCoalescer.flush(eventRunId);
      if (evt.runId !== eventRunId) {
        agentTextCoalescer.flush(evt.runId);
      }
    }
    const toolVerbose = isToolEvent ? resolveToolVerboseLevel(evt.runId, sessionKey) : "off";
    const teamChatMessages = isToolEvent ? readTeamChatToolMessages(evt.data) : [];
    const toolsLoaded = isToolEvent ? readToolsLoadedSummary(evt.data) : null;
    const toolAgentPayload =
      isToolEvent && (teamChatMessages.length > 0 || toolsLoaded)
        ? {
            ...agentPayload,
            data: {
              ...agentPayload.data,
              ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
              ...(toolsLoaded ? { toolsLoaded } : {}),
            },
          }
        : agentPayload;
    // Build tool payload: strip result/partialResult unless verbose=full
    const toolPayload =
      isToolEvent && toolVerbose !== "full"
        ? (() => {
            const data = toolAgentPayload.data ? { ...toolAgentPayload.data } : {};
            delete data.result;
            delete data.partialResult;
            return sessionKey ? { ...eventForClients, sessionKey, data } : { ...eventForClients, data };
          })()
        : toolAgentPayload;
    if (last > 0 && evt.seq !== last + 1 && !isPassthroughRun) {
      broadcast("agent", {
        runId: eventRunId,
        stream: "error",
        ts: Date.now(),
        sessionKey,
        data: {
          reason: "seq gap",
          expected: last + 1,
          received: evt.seq,
        },
      });
    }
    agentRunSeq.set(evt.runId, evt.seq);
    const lifecyclePhase = evt.stream === "lifecycle" && typeof evt.data?.phase === "string" ? evt.data.phase : null;
    const heldOutage = lifecyclePhase === "error" && readAgentRunRefusedBeforeWork(evt.runId)?.held === true;
    if (isToolEvent) {
      const toolPhase = typeof evt.data?.phase === "string" ? evt.data.phase : "";
      // Flush pending assistant text before tool-start events so clients can
      // render complete pre-tool text above tool cards (not truncated by delta throttle).
      if (toolPhase === "start" && isControlUiVisible && sessionKey && !isAborted) {
        flushBufferedChatDeltaIfNeeded(sessionKey, clientRunId, evt.runId, evt.seq);
      }
      // Always broadcast tool events to registered WS recipients with
      // tool-events capability, regardless of verboseLevel. The verbose
      // setting only controls whether tool details are sent as channel
      // messages to messaging surfaces (Telegram, Discord, etc.).
      const recipients = toolEventRecipients.get(evt.runId);
      if (recipients && recipients.size > 0) {
        broadcastToConnIds("agent", toolPayload, recipients);
      }
      // Session subscribers power operator UIs that attach to an existing
      // in-flight session after the run has already started. Those clients do
      // not know the runId in advance, so they cannot register as run-scoped
      // tool recipients. Mirror tool lifecycle onto a session-scoped event so
      // they can render live pending tool cards without polling history.
      if (sessionKey) {
        const sessionSubscribers = sessionEventSubscribers.getAll();
        if (sessionSubscribers.size > 0) {
          broadcastToConnIds("session.tool", toolPayload, sessionSubscribers, { dropIfSlow: true });
        }
      }
    } else if (isTextStreamEvent) {
      // WS clients and node subscribers are fed from the SAME coalesced output,
      // so a node sees exactly the frames a browser does. Both gates are read
      // here rather than at the two old call sites, because the frame that
      // finally goes out may belong to a later event than this one.
      const wantsBroadcast = !isPassthroughRun;
      const wantsNodeSend = isControlUiVisible && Boolean(sessionKey);
      if (wantsBroadcast || wantsNodeSend) {
        agentTextCoalescer.push(agentPayload, (payload) => {
          if (wantsBroadcast) {
            broadcast("agent", payload);
          }
          if (wantsNodeSend && sessionKey) {
            nodeSendToSession(sessionKey, "agent", payload);
          }
        });
      }
    } else if (!isPassthroughRun && !heldOutage) {
      broadcast("agent", agentPayload);
    }

    // Per-run lifecycle trace so the run timeline (start/end/error, plus the
    // tools-loaded auto-continuation runs) is visible in the runtime log. This
    // is the breadcrumb needed to diagnose UI run-state desyncs (stuck spinner,
    // out-of-order state) where the agent finished server-side but the client
    // never saw a clean end. Only fires on lifecycle frames, not deltas.
    if (lifecyclePhase) {
      chatLifecycleLog.info(
        `run ${lifecyclePhase}: runId=${evt.runId} clientRunId=${clientRunId} seq=${evt.seq} sessionKey=${sessionKey ?? "?"}${isAborted ? " aborted=true" : ""}${chatLink ? " linked=true" : ""}${
          lifecyclePhase !== "start" && typeof evt.data?.stopReason === "string"
            ? ` stopReason=${evt.data.stopReason}`
            : ""
        }${
          // The error's own text, cut and on one line (A-1125-49: a halted harness's woken turn logged
          // `run error` with nothing saying why).
          lifecyclePhase === "error" && evt.data?.error ? ` error=${JSON.stringify(formatForLog(evt.data.error))}` : ""
        }`,
      );
    }
    // An attempt ended while retry/account/model recovery still owns the run.
    // Keep the chat link, context and accept marker intact, and write no error
    // frame or durable system-error entry. `fallbackPending` is retained for
    // compatibility with older runners; new runners use the explicit phase.
    if (lifecyclePhase === "attempt_error" || (lifecyclePhase === "error" && evt.data?.fallbackPending === true)) {
      return;
    }

    // A failed team-chat target has no final assistant transcript for the
    // normal callback path. Notify its sender only for a genuine terminal
    // outcome. Generic aborted ends are intentionally excluded: tool loading,
    // yielding and steering reuse that shape without ending the conversation.
    const autoContinuationPending = sessionKey ? Boolean(peekAutoContinuationPending(sessionKey)) : false;
    // The run status a phone shows outside the app: a chat's runs only, never infrastructure.
    const followsRunProgress = Boolean(onRunProgress && sessionKey && isControlUiVisible && !isInternalPassthroughRun);
    if (followsRunProgress && sessionKey) {
      if (lifecyclePhase === "start") {
        const startedAt = evt.data?.startedAt;
        tellRunProgress({
          type: "start",
          chatId: sessionKey,
          runId: clientRunId,
          startedAtMs: typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : evt.ts,
        });
      } else if (isToolEvent && evt.data?.phase === "start" && typeof evt.data?.name === "string") {
        tellRunProgress({
          type: "tool",
          chatId: sessionKey,
          runId: clientRunId,
          toolName: evt.data.name,
        });
      }
    }
    const stopReason = typeof evt.data?.stopReason === "string" ? evt.data.stopReason : undefined;
    const structuredAbortReason = readAbortReason(evt.data?.abortReason);
    const malformedToolCall =
      lifecyclePhase === "error" ? normalizeMalformedToolCallLifecycleData(evt.data?.malformedToolCall) : undefined;
    let malformedToolCallRecoveryQueued = false;
    if (malformedToolCall && sessionKey && !autoContinuationPending && onMalformedToolCallFailure) {
      try {
        malformedToolCallRecoveryQueued = onMalformedToolCallFailure({
          runId: evt.runId,
          sessionKey,
          malformedToolCall,
          runContext,
        });
      } catch (error) {
        chatLifecycleLog.warn(`tool-call recovery queue failed: runId=${evt.runId} error=${formatForLog(error)}`);
      }
    }
    if (
      followsRunProgress &&
      sessionKey &&
      (lifecyclePhase === "end" || lifecyclePhase === "error") &&
      !autoContinuationPending &&
      !malformedToolCallRecoveryQueued &&
      !heldOutage
    ) {
      // A turn that goes on in a continuation run, or in the recovery of a malformed tool call, has not ended for the person.
      tellRunProgress({
        type: "end",
        chatId: sessionKey,
        runId: clientRunId,
        outcome: runWasAborted ? "stopped" : lifecyclePhase === "error" ? "failed" : "done",
      });
    }
    // Only a session that waits for the reset (one with a lead) skips the terminal failure (#1211 review P2-2).
    const isCooldownWaitError =
      lifecyclePhase === "error" &&
      hasCooldownResetAt(evt) &&
      Boolean(sessionKey) &&
      sessionKeyWaitsForReset(sessionKey!);
    const terminalFailureOutcome = (() => {
      if (autoContinuationPending || isCooldownWaitError || heldOutage) {
        return undefined;
      }
      if (lifecyclePhase === "error") {
        const errorMessage = evt.data?.error ? formatForLog(evt.data.error) : undefined;
        if (classifyRunErrorToSystemEntry(errorMessage).type === "timeout") {
          return "timeout" as const;
        }
        return isAborted ? ("aborted" as const) : ("error" as const);
      }
      if (lifecyclePhase === "end" && isAborted) {
        return stopReason === "timeout" ? ("timeout" as const) : ("aborted" as const);
      }
      if (
        lifecyclePhase === "end" &&
        evt.data?.aborted === true &&
        stopReason === "timeout" &&
        (structuredAbortReason === "request_timeout" || structuredAbortReason === "candidate_timeout")
      ) {
        return "timeout" as const;
      }
      return undefined;
    })();
    if (terminalFailureOutcome && !malformedToolCallRecoveryQueued) {
      try {
        onTeamChatTerminalFailure?.({
          runId: evt.runId,
          outcome: terminalFailureOutcome,
          runContext,
        });
      } catch (error) {
        chatLifecycleLog.warn(`team-chat terminal callback failed: runId=${evt.runId} error=${formatForLog(error)}`);
      }
    }

    if (sessionKey && lifecyclePhase === "start") {
      const continuationId = runContext?.inputProvenance?.continuationId;
      // An uncorrelated legacy continuation fails open and leaves newer state
      // untouched; its TTL remains the fallback cleanup.
      if (continuationId && isToolsLoadContinuationInputProvenance(runContext.inputProvenance)) {
        clearAutoContinuationPending(sessionKey, continuationId);
      }
      // Record this run as in-flight (for gateway-restart detection) and lazily
      // surface any restart that interrupted a previous run on this session.
      markRunActive({
        sessionKey,
        runId: clientRunId,
        ...(runContext?.cronJobId ? { cronJobId: runContext.cronJobId } : {}),
      });
      // The real run has registered; the accept marker has done its job and must
      // not double-count -- activeRunId takes over from here.
      clearAcceptPending({ sessionKey, runId: clientRunId });
    }

    // Model fallback: the run fell back off the selected model to another one.
    // Record it as an in-line system entry so the timeline + the model show why
    // the answering model changed. One per run, best-effort: the embedded
    // runner has usually written the run's entry already when it opened the
    // fallback candidate, and this one is for a run it wrote nothing for. The
    // ledger is keyed by the agent run id both writers share; the idempotency
    // key below stays as the transcript's own guard (#70).
    if (sessionKey && lifecyclePhase === "fallback" && !runHasFallbackEntry(evt.runId)) {
      noteRunFallbackEntry(evt.runId);
      try {
        const d = evt.data ?? {};
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const fromProvider = str(d.selectedProvider);
        const fromModel = str(d.selectedModel);
        const toProvider = str(d.activeProvider);
        const toModel = str(d.activeModel);
        const reason = str(d.reasonSummary);
        const from = [fromProvider, fromModel].filter(Boolean).join("/") || "the selected model";
        const to = [toProvider, toModel].filter(Boolean).join("/") || "a fallback model";
        appendRunBoundSystemEntry(
          {
            sessionKey,
            type: "model-fallback",
            severity: "warn",
            text: `Model fell back from ${from} to ${to}${reason ? ` (${reason})` : ""}.`,
            rollupKey: `${fromProvider ?? "model"}:model-fallback`,
            data: { fromProvider, fromModel, toProvider, toModel, reason, runId: clientRunId },
            idempotencyKey: `${clientRunId}:model-fallback`,
          },
          runContext?.beforeTranscriptWrite,
        );
      } catch {
        // best-effort timeline record
      }
    }

    // Account failover: a user-pinned account hit a limit and a sibling in the
    // same pool took over for this turn. Record a visible plain-fact line in
    // the chat while keeping the stored pin intact (T-1210, D-1201).
    if (sessionKey && lifecyclePhase === "account_failover") {
      try {
        const d = evt.data ?? {};
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const text = str(d.text);
        const fromProfileId = str(d.fromProfileId);
        const toProfileId = str(d.toProfileId);
        if (text && fromProfileId && toProfileId) {
          const fromLabel = str(d.fromLabel);
          const toLabel = str(d.toLabel);
          const poolId = str(d.poolId);
          // A sandboxed session's notice: its agent reads `text` (stand-ins only); the operator's view shows this.
          const operatorText = str(d.operatorText);
          const resetUntil =
            typeof d.resetUntil === "number" && Number.isFinite(d.resetUntil) ? d.resetUntil : undefined;
          appendRunBoundSystemEntry(
            {
              sessionKey,
              type: "account-failover",
              severity: "info",
              text,
              rollupKey: `${fromProfileId}:account-failover`,
              data: {
                fromProfileId,
                toProfileId,
                ...(fromLabel ? { fromLabel } : {}),
                ...(toLabel ? { toLabel } : {}),
                ...(poolId ? { poolId } : {}),
                ...(resetUntil !== undefined ? { resetUntil } : {}),
                ...(operatorText ? { operatorText } : {}),
                runId: clientRunId,
              },
              idempotencyKey: `${clientRunId}:account-failover:${fromProfileId}:${toProfileId}`,
            },
            runContext?.beforeTranscriptWrite,
          );
        }
      } catch {
        // best-effort timeline record
      }
    }

    // The turn waits out a router's rest after a provider overload: one line in the chat says so.
    if (lifecyclePhase === "provider_wait" && runContext) {
      runContext.waitedOutOverload = true;
    }
    if (sessionKey && lifecyclePhase === "provider_wait" && typeof evt.data?.text === "string" && evt.data.text) {
      try {
        appendRunBoundSystemEntry(
          {
            sessionKey,
            type: "usage-notice",
            severity: "info",
            text: evt.data.text,
            data: { runId: clientRunId },
            idempotencyKey: `${clientRunId}:provider-wait`,
          },
          runContext?.beforeTranscriptWrite,
        );
      } catch {
        // best-effort timeline record
      }
    }

    if (isControlUiVisible && sessionKey) {
      // Send tool events to node/channel subscribers only when verbose is enabled;
      // WS clients already received the event above via broadcastToConnIds.
      // Text streams are delivered by the coalescer above, which feeds this
      // same node send from the merged frame.
      if (!isTextStreamEvent && !heldOutage && (!isToolEvent || toolVerbose !== "off")) {
        if (isToolEvent || !isCardOnlyBroadcastEvent("agent", agentPayload)) {
          const nodePayload = isToolEvent
            ? toolPayload
            : redactBroadcastEventForNonOwner("agent", agentPayload).payload;
          nodeSendToSession(sessionKey, "agent", nodePayload);
        }
      }
      // Before the terminal chain, because both of its cleanup branches delete
      // the delta bookkeeping this reads, and a shutdown-aborted run takes the
      // ordinary finalise branch rather than the aborted one.
      //
      // Synchronous on purpose: deferLifecycleDurability runs in setImmediate
      // and a shutdown outruns it, so an entry written there is lost in the one
      // case it exists for (#549 is that same deferral, found the same way).
      //
      // deltaLastBroadcastLen, not buffers.length: the buffer is merged
      // accumulated text and the aborted branch does not flush before deleting,
      // so it can hold a chunk the client never received.
      if (sessionKey && runWasAborted && (lifecyclePhase === "end" || lifecyclePhase === "error")) {
        const drainCause = getGatewayDrainCause();
        if (drainCause) {
          noteGatewayInterruptedRun({
            sessionKey,
            runId: clientRunId,
            interruptedBy: drainCause,
            deliveredChars: chatRunState.deltaLastBroadcastLen.get(clientRunId) ?? 0,
            // A chat turn is owed its continuation when the runtime comes back.
            resumeAtNextBoot: true,
          });
        }
      }
      if (!isAborted && evt.stream === "assistant" && typeof evt.data?.text === "string") {
        emitChatDelta(sessionKey, clientRunId, evt.runId, evt.seq, evt.data.text, evt.data.delta);
        const replySoFar = chatRunState.buffers.get(clientRunId);
        if (followsRunProgress && replySoFar) {
          tellRunProgress({
            type: "text",
            chatId: sessionKey,
            runId: clientRunId,
            text: replySoFar,
          });
        }
      } else if (!isAborted && (lifecyclePhase === "end" || lifecyclePhase === "error")) {
        const evtStopReason = typeof evt.data?.stopReason === "string" ? evt.data.stopReason : undefined;
        if (chatLink) {
          const finished = chatRunState.registry.shift(evt.runId);
          if (!finished) {
            clearAgentRunContext(evt.runId);
            return;
          }
          emitChatFinal(
            finished.sessionKey,
            finished.clientRunId,
            evt.runId,
            evt.seq,
            lifecyclePhase === "error" ? "error" : "done",
            evt.data?.error,
            evtStopReason,
            malformedToolCallRecoveryQueued,
            evt.data,
            runContext?.beforeTranscriptWrite,
          );
        } else {
          emitChatFinal(
            sessionKey,
            eventRunId,
            evt.runId,
            evt.seq,
            lifecyclePhase === "error" ? "error" : "done",
            evt.data?.error,
            evtStopReason,
            malformedToolCallRecoveryQueued,
            evt.data,
            runContext?.beforeTranscriptWrite,
          );
        }
      } else if (isAborted && (lifecyclePhase === "end" || lifecyclePhase === "error")) {
        chatRunState.abortedRuns.delete(clientRunId);
        chatRunState.abortedRuns.delete(evt.runId);
        chatRunState.buffers.delete(clientRunId);
        chatRunState.deltaSentAt.delete(clientRunId);
        if (chatLink) {
          chatRunState.registry.remove(evt.runId, clientRunId, sessionKey);
        }
      }
    }

    if (lifecyclePhase === "end" || lifecyclePhase === "error") {
      toolEventRecipients.markFinal(evt.runId);
      // Already flushed at the top of this pass, because a lifecycle frame is
      // not a text frame. This only forgets the run.
      agentTextCoalescer.drop(evt.runId);
      agentTextCoalescer.drop(clientRunId);
      clearAgentRunContext(evt.runId);
      agentRunSeq.delete(evt.runId);
      agentRunSeq.delete(clientRunId);
      // Drop any accept marker so it can never re-assert "active" after a clean
      // end (runs before the sessions.changed broadcast below, in this same
      // synchronous pass).
      if (sessionKey) {
        clearAcceptPending({ sessionKey, runId: clientRunId });
      }
    }

    // A run that cannot start at once says so (queued-runs.ts): the web chat
    // shows its turn as queued, as it shows an accepted one, rather than idle
    // while the turn waits. Nothing about the session is persisted for it.
    if (sessionKey && lifecyclePhase === QUEUED_LIFECYCLE_PHASE && !isInternalPassthroughRun) {
      const queuedConnIds = sessionEventSubscribers.getAll();
      if (queuedConnIds.size > 0) {
        broadcastToConnIds(
          "sessions.changed",
          {
            sessionKey,
            phase: QUEUED_LIFECYCLE_PHASE,
            runId: evt.runId,
            ts: evt.ts,
            status: "running",
            queuedRunPending: true,
            sessionActivity: resolveSessionActivity({
              sessionKey,
              queuedRunPending: true,
              status: "running",
            }),
          },
          queuedConnIds,
          { dropIfSlow: true },
        );
      }
    }

    const shouldPersistLifecycle = lifecyclePhase === "start" || lifecyclePhase === "end" || lifecyclePhase === "error";
    const lifecycleSnapshot =
      sessionKey && shouldPersistLifecycle ? buildSessionEventSnapshot(sessionKey, evt, heldOutage) : undefined;
    if (shouldPersistLifecycle) {
      // The session whose message started this run: a teammate message, or an
      // input provenance naming one (a manager's steer or send).
      const turnFrom = lifecyclePhase === "start" ? resolveTurnSenderSession(runContext) : undefined;
      // Read before the run's context goes: the end is told to the session's
      // manager unless someone outside, or another session, started the run.
      const failed = lifecyclePhase === "error" || evt.data?.stopReason === "timeout";
      const cutOrOverloaded = evt.data?.overloadedEnd !== undefined || evt.data?.connectionCutEnd === true;
      const unanswered = failed && (runContext?.waitedOutOverload === true || cutOrOverloaded);
      const startedBy = lifecyclePhase === "start" ? undefined : resolveRunStarter(runContext, { unanswered });
      deferLifecycleDurability({
        event: evt,
        runId: clientRunId,
        sessionKey,
        terminal: lifecyclePhase === "end" || lifecyclePhase === "error",
        keepMarker: runWasAborted && Boolean(getGatewayDrainCause()),
        ...(turnFrom ? { turnFrom } : {}),
        ...(turnFrom && runContext?.queuedAt !== undefined ? { queuedAt: runContext.queuedAt } : {}),
        ...(startedBy ? { startedBy } : {}),
        ...(heldOutage ? { heldOutage: true } : {}),
      });
    }

    if (sessionKey && shouldPersistLifecycle && !isInternalPassthroughRun) {
      const sessionEventConnIds = sessionEventSubscribers.getAll();
      if (sessionEventConnIds.size > 0) {
        broadcastToConnIds(
          "sessions.changed",
          {
            sessionKey,
            phase: lifecyclePhase,
            runId: evt.runId,
            ts: evt.ts,
            // The chat that spawned this one: the team strip admits a
            // lifecycle frame by member key or parent key, and a brand-new
            // helper is neither until its frames say who spawned it (mai probe
            // 2026-09-16: the parent rode only the message frames, never start
            // or end). Registry runs know their requester; a team-chat helper
            // (a2a) never enters the registry, so its store entry's spawner
            // is the fallback, one point read per start and end.
            parentSessionKey: resolveSpawnerKey(sessionKey),
            ...lifecycleSnapshot,
          },
          sessionEventConnIds,
          { dropIfSlow: true },
        );
      }
    }

    // LAST, and only on a clean end. The chat's name is the one thing here that
    // may talk to a provider, so it goes behind every frame this pass emits and
    // never in front of one: `scheduleAutoTitle` returns after a map lookup and
    // does its reading and its model call on its own, so a run end is never
    // waiting on a title. An error inside it can never reach this handler --
    // see the titler's own catch.
    if (sessionKey && lifecyclePhase === "end" && !runWasAborted) {
      scheduleAutoTitle({ sessionKey });
    }
  };
}
