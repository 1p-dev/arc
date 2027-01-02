import crypto from "node:crypto";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { steerIntoHarnessTurn } from "../acp/harness-steer.js";
import { clearSessionQueues } from "../auto-reply/reply/queue.js";
import {
  describeRunStatus,
  resolveSubagentLabel,
  resolveSubagentTargetFromRuns,
  sortSubagentRuns,
  type SubagentTargetResolution,
} from "../auto-reply/reply/subagents-utils.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { getSessionEntry, resolveStorePath, SessionStore } from "../config/sessions.js";
import { callGateway } from "../gateway/call.js";
import { releaseRestartPause } from "../gateway/restart-release.js";
import { noticeHaltedSessionStopped } from "../gateway/session-end-notices.js";
import {
  cancelGatewayHarnessTurn,
  endGatewayHarnessProcesses,
  quietGatewaySession,
  recordGatewaySessionStop,
  stopGatewaySessionRuns,
} from "../gateway/session-run-stop.js";
import { logVerbose } from "../globals.js";
import { lockNow } from "../locks/service-state.js";
import { giveUpUnstartedLocks, leaveLockQueues, listActiveLocksForResource } from "../locks/service.js";
import { isSubagentSessionKey, parseAgentSessionKey, type ParsedAgentSessionKey } from "../routing/session-key.js";
import { cancelSessionRunNotices } from "../run-notice/cancel.js";
import { endSeatKeysOfSession } from "../seat-keys/end.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { type TurnOrigin, turnProvenanceStamp } from "../sessions/message-origin.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { isSessionAncestor } from "../sessions/session-subtree.js";
import {
  formatDurationCompact,
  formatTokenUsageDisplay,
  resolveTotalTokens,
  truncateLine,
} from "../shared/subagents-format.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { markerForOneHalt } from "./bash-process-halt.js";
import { fenceSessionForHalt } from "./halt-fence.js";
import { keptHaltedInputs } from "./halted-inputs.js";
import { harnessAgentUseRefusal, harnessDriverStamp } from "./harness-permissions/index.js";
import { AGENT_LANE_SUBAGENT } from "./lanes.js";
import { isSessionTurnPreparing } from "./pi-embedded-runner/handed-over-turns.js";
import type { QueuedRunState } from "./pi-embedded-runner/queued-runs.js";
import { isSessionTurnComing } from "./pi-embedded-runner/session-turn-coming.js";
import { abortEmbeddedPiRun, isEmbeddedPiRunActive } from "./pi-embedded.js";
import { runFailureForChat } from "./run-failure-for-chat.js";
import { haltSessionBranch, quoteSessionName, type BranchHaltResult } from "./session-branch-halt.js";
import { stopSessionBranch, type BranchStopResult } from "./session-branch-stop.js";
import { holdQueueForSteerRestart } from "./steer-restart-hold.js";
import { resolveStoredSubagentCapabilities } from "./subagent-capabilities.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { resolveSubagentReach, type SubagentReach } from "./subagent-reach.js";
import {
  clearSubagentRunSteerRestart,
  countPendingDescendantRuns,
  getSubagentRunByChildSessionKey,
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
  listSubagentRunsForController,
  markSubagentRunTerminated,
  markSubagentRunForSteerRestart,
  replaceSubagentRunAfterSteer,
  type SubagentRunRecord,
} from "./subagent-registry.js";
import {
  extractAssistantText,
  resolveInternalSessionKey,
  resolveMainSessionAlias,
  stripToolMessages,
} from "./tools/sessions-helpers.js";
import { readRunTurnOrigin } from "./turn-origin.js";

export const DEFAULT_RECENT_MINUTES = 30;
export const MAX_RECENT_MINUTES = 24 * 60;
export const MAX_STEER_MESSAGE_CHARS = 4_000;
export const STEER_RATE_LIMIT_MS = 2_000;
export const STEER_ABORT_SETTLE_TIMEOUT_MS = 5_000;

const steerRateLimit = new Map<string, number>();

type GatewayCaller = typeof callGateway;

type SubagentControlDeps = {
  callGateway: GatewayCaller;
  isSessionAncestor: typeof isSessionAncestor;
};

const defaultSubagentControlDeps: SubagentControlDeps = {
  callGateway,
  isSessionAncestor,
};

let subagentControlDeps: SubagentControlDeps = defaultSubagentControlDeps;

export type SessionEntryResolution = {
  storePath: string;
  entry: SessionEntry | undefined;
};

export type ResolvedSubagentController = {
  controllerSessionKey: string;
  callerSessionKey: string;
  callerIsSubagent: boolean;
  controlScope: "children" | "none";
  /**
   * How far control reaches (arc): `descendants` is any session below this
   * one by the stored links; `children`, and absent, is only the sessions it
   * spawned itself, the rule before arc (subagent-reach.ts says who keeps it).
   */
  reach?: SubagentReach;
  /** The run the caller's turn executes in: what the controller sends carries its origin. */
  callerRunId?: string;
  /** The resolved turn origin when a typed command acts as the controller without an active run. */
  callerTurnOrigin?: TurnOrigin;
};

export type SubagentListItem = {
  index: number;
  line: string;
  runId: string;
  sessionKey: string;
  label: string;
  task: string;
  status: string;
  pendingDescendants: number;
  runtime: string;
  runtimeMs: number;
  childSessions?: string[];
  model?: string;
  totalTokens?: number;
  startedAt?: number;
  endedAt?: number;
};

export type BuiltSubagentList = {
  total: number;
  active: SubagentListItem[];
  recent: SubagentListItem[];
  text: string;
};

function resolveStorePathForKey(cfg: PlayerOneConfig, key: string, parsed?: ParsedAgentSessionKey | null) {
  return resolveStorePath(cfg.session?.store, {
    agentId: parsed?.agentId,
  });
}

export function resolveSessionEntryForKey(params: {
  cfg: PlayerOneConfig;
  key: string;
  cache: Map<string, Record<string, SessionEntry>>;
}): SessionEntryResolution {
  const parsed = parseAgentSessionKey(params.key);
  const storePath = resolveStorePathForKey(params.cfg, params.key, parsed);
  // Point query, memoised per store AND key (#735). This read the whole store to
  // answer `store[params.key]`, and the cache only saved the SECOND key in a
  // store from paying for it again -- the first still deserialised every row.
  // The cache stays because the controller walk asks for the same key more than
  // once; it now holds one entry rather than a namespace.
  let store = params.cache.get(storePath);
  if (!store) {
    store = {};
    params.cache.set(storePath, store);
  }
  if (!(params.key in store)) {
    const entry = getSessionEntry(storePath, params.key);
    if (entry) {
      store[params.key] = entry;
    }
  }
  return {
    storePath,
    entry: store[params.key],
  };
}

export function resolveSubagentController(params: {
  cfg: PlayerOneConfig;
  agentSessionKey?: string;
  /** Absent keeps the rule before arc: only the sessions this one spawned. */
  reach?: SubagentReach;
  /** The run the caller's turn executes in. */
  callerRunId?: string;
}): ResolvedSubagentController {
  const { mainKey, alias } = resolveMainSessionAlias(params.cfg);
  const callerRaw = params.agentSessionKey?.trim() || alias;
  const callerSessionKey = resolveInternalSessionKey({
    key: callerRaw,
    alias,
    mainKey,
  });
  const reach = {
    ...(params.reach ? { reach: params.reach } : {}),
    ...(params.callerRunId ? { callerRunId: params.callerRunId } : {}),
  };
  if (!isSubagentSessionKey(callerSessionKey)) {
    return {
      controllerSessionKey: callerSessionKey,
      callerSessionKey,
      callerIsSubagent: false,
      controlScope: "children",
      ...reach,
    };
  }
  const capabilities = resolveStoredSubagentCapabilities(callerSessionKey, {
    cfg: params.cfg,
  });
  return {
    controllerSessionKey: callerSessionKey,
    callerSessionKey,
    callerIsSubagent: true,
    controlScope: capabilities.controlScope,
    ...reach,
  };
}

export function listControlledSubagentRuns(controllerSessionKey: string): SubagentRunRecord[] {
  return sortSubagentRuns(listSubagentRunsForController(controllerSessionKey));
}

/**
 * Helper sessions this controller spawned that the subagent registry holds no
 * run for.
 *
 * `teammate action="start"` opens a helper with `sessions.create` plus a
 * `spawnedBy` link and the parent's `childSessionKeys` forward index; it never
 * goes through `subagent-spawn`, so it never gets a `SubagentRunRecord`. The
 * tool's contract is "spawned sub-agents for this requester session" and a
 * teammate helper is one -- spawned by, owned by and killable from the same
 * session -- but `list` reported none and `kill` answered "Unknown subagent
 * session" for a helper that was demonstrably working, so a running helper
 * could not be listed or stopped (shakedown 0.3.188, finding F3).
 *
 * These are read-only views over the session store, shaped like a run so the
 * one resolve/kill/steer path serves both populations. The registry is
 * deliberately NOT written: registering a run arms its completion lifecycle,
 * and team chat has no completion callback by design -- a reply is an explicit
 * `teammate` send (`docs/technical/subsystems/teams.md`). Registering would
 * also need a real agent run id, which a teammate exchange does not own.
 *
 * Liveness comes from the active embedded run, which is the same fact `kill`
 * acts on, so a session listed as running is a session `kill` can stop.
 */
export function listControlledSpawnedSessions(params: {
  cfg: PlayerOneConfig;
  controllerSessionKey: string;
}): SubagentRunRecord[] {
  const cache = new Map<string, Record<string, SessionEntry>>();
  const controller = resolveSessionEntryForKey({
    cfg: params.cfg,
    key: params.controllerSessionKey,
    cache,
  }).entry;
  const childKeys = Array.isArray(controller?.childSessionKeys) ? controller.childSessionKeys : [];
  const seen = new Set<string>();
  const views: SubagentRunRecord[] = [];
  for (const raw of childKeys) {
    const childSessionKey = typeof raw === "string" ? raw.trim() : "";
    if (!childSessionKey || seen.has(childSessionKey)) {
      continue;
    }
    seen.add(childSessionKey);
    // The registry owns any child it knows; this is the remainder only.
    if (getSubagentRunByChildSessionKey(childSessionKey)) {
      continue;
    }
    const entry = resolveSessionEntryForKey({
      cfg: params.cfg,
      key: childSessionKey,
      cache,
    }).entry;
    if (!entry?.sessionId) {
      continue;
    }
    // The forward index is a list the spawn appended to, not proof: a child a
    // move gave another manager may still be in it, and the view this builds
    // is owned by the controller outright. A child that reports to another
    // session (`leadKeyOf`) is not this one's.
    const lead = leadKeyOf(entry);
    if (lead && lead.toLowerCase() !== params.controllerSessionKey.trim().toLowerCase()) {
      continue;
    }
    views.push(
      buildSpawnedSessionRunView({
        childSessionKey,
        controllerSessionKey: params.controllerSessionKey,
        entry: { ...entry, sessionId: entry.sessionId },
      }),
    );
  }
  return views;
}

function isSessionRunActive(sessionKey: string, entry?: SessionEntry, ignorePersistedAcpState = false): boolean {
  return (
    (entry?.sessionId ? isEmbeddedPiRunActive(entry.sessionId, { orWaiting: true }) : false) ||
    isSessionTurnComing({ sessionKey, sessionId: entry?.sessionId }) ||
    (!ignorePersistedAcpState && entry?.acp?.state === "running") ||
    getAcpSessionManager().hasLiveTurn(sessionKey)
  );
}

/**
 * A session the registry holds no run for, shaped like a run so the one
 * resolve/kill/steer path serves both (see listControlledSpawnedSessions).
 * `controllerSessionKey` is the session it hangs from: its spawner for a
 * child, its own stored parent for a session further down.
 */
export function buildSpawnedSessionRunView(params: {
  childSessionKey: string;
  controllerSessionKey: string;
  entry: SessionEntry & { sessionId: string };
}): SubagentRunRecord {
  const { childSessionKey, entry } = params;
  // A coding harness's turn runs in the ACP manager, not as an embedded run;
  // its row says while one runs. A turn on its way to its start is live too,
  // wherever it waits: a stop has to reach it (`session-turn-coming.ts`).
  const active = isSessionRunActive(childSessionKey, entry);
  const label = entry.label?.trim() || childSessionKey;
  const startedAt = entry.startedAt ?? entry.updatedAt ?? Date.now();
  return {
    // The session key is the run identity here: there is no agent run id to
    // borrow, and it is what an agent has in hand from the teammate result.
    runId: childSessionKey,
    childSessionKey,
    controllerSessionKey: params.controllerSessionKey,
    requesterSessionKey: params.controllerSessionKey,
    requesterDisplayKey: params.controllerSessionKey,
    task: label,
    label,
    cleanup: "keep",
    spawnMode: "session",
    createdAt: startedAt,
    startedAt,
    sessionStartedAt: startedAt,
    // The row's `runtimeMs` is the last run's whole span, which the list adds
    // again from `startedAt` to `endedAt`: it counts only where the row has no
    // start to measure from.
    accumulatedRuntimeMs: entry.startedAt === undefined ? (entry.runtimeMs ?? 0) : 0,
    cleanupHandled: true,
    ...(entry.model ? { model: entry.model } : {}),
    ...(active
      ? {}
      : {
          endedAt: entry.endedAt ?? entry.updatedAt ?? Date.now(),
          // A stopped session reads as stopped, as the sessions list reads it
          // (`status: "killed"`), not as the clean end the view would show.
          ...(entry.status === "killed" ? { endedReason: SUBAGENT_ENDED_REASON_KILLED } : {}),
        }),
  } as SubagentRunRecord;
}

/** Every helper this controller owns: registry runs first, then spawned sessions the registry has no run for. */
export function listControlledSubagentRunsAndSessions(params: {
  cfg: PlayerOneConfig;
  controllerSessionKey: string;
}): SubagentRunRecord[] {
  return sortSubagentRuns([
    ...listSubagentRunsForController(params.controllerSessionKey),
    ...listControlledSpawnedSessions(params),
  ]);
}

export function createPendingDescendantCounter() {
  const pendingDescendantCache = new Map<string, number>();
  return (sessionKey: string) => {
    if (pendingDescendantCache.has(sessionKey)) {
      return pendingDescendantCache.get(sessionKey) ?? 0;
    }
    const pending = Math.max(0, countPendingDescendantRuns(sessionKey));
    pendingDescendantCache.set(sessionKey, pending);
    return pending;
  };
}

export function isActiveSubagentRun(entry: SubagentRunRecord, pendingDescendantCount: (sessionKey: string) => number) {
  return !entry.endedAt || pendingDescendantCount(entry.childSessionKey) > 0;
}

function resolveModelRef(entry?: SessionEntry) {
  const model = typeof entry?.model === "string" ? entry.model.trim() : "";
  const provider = typeof entry?.modelProvider === "string" ? entry.modelProvider.trim() : "";
  if (model.includes("/")) {
    return model;
  }
  if (model && provider) {
    return `${provider}/${model}`;
  }
  if (model) {
    return model;
  }
  if (provider) {
    return provider;
  }
  const overrideModel = typeof entry?.modelOverride === "string" ? entry.modelOverride.trim() : "";
  const overrideProvider = typeof entry?.providerOverride === "string" ? entry.providerOverride.trim() : "";
  if (overrideModel.includes("/")) {
    return overrideModel;
  }
  if (overrideModel && overrideProvider) {
    return `${overrideProvider}/${overrideModel}`;
  }
  if (overrideModel) {
    return overrideModel;
  }
  return overrideProvider || undefined;
}

function resolveModelDisplay(entry?: SessionEntry, fallbackModel?: string) {
  const modelRef = resolveModelRef(entry) || fallbackModel || undefined;
  if (!modelRef) {
    return "model n/a";
  }
  const slash = modelRef.lastIndexOf("/");
  if (slash >= 0 && slash < modelRef.length - 1) {
    return modelRef.slice(slash + 1);
  }
  return modelRef;
}

function buildListText(params: {
  active: Array<{ line: string }>;
  recent: Array<{ line: string }>;
  recentMinutes: number;
}) {
  const lines: string[] = [];
  lines.push("active subagents:");
  if (params.active.length === 0) {
    lines.push("(none)");
  } else {
    lines.push(...params.active.map((entry) => entry.line));
  }
  lines.push("");
  lines.push(`recent (last ${params.recentMinutes}m):`);
  if (params.recent.length === 0) {
    lines.push("(none)");
  } else {
    lines.push(...params.recent.map((entry) => entry.line));
  }
  return lines.join("\n");
}

export function buildSubagentList(params: {
  cfg: PlayerOneConfig;
  runs: SubagentRunRecord[];
  recentMinutes: number;
  taskMaxChars?: number;
}): BuiltSubagentList {
  const now = Date.now();
  const recentCutoff = now - params.recentMinutes * 60_000;
  const cache = new Map<string, Record<string, SessionEntry>>();
  const pendingDescendantCount = createPendingDescendantCounter();
  let index = 1;
  const buildListEntry = (entry: SubagentRunRecord, runtimeMs: number) => {
    const sessionEntry = resolveSessionEntryForKey({
      cfg: params.cfg,
      key: entry.childSessionKey,
      cache,
    }).entry;
    const totalTokens = resolveTotalTokens(sessionEntry);
    const usageText = formatTokenUsageDisplay(sessionEntry);
    const pendingDescendants = pendingDescendantCount(entry.childSessionKey);
    const status = describeRunStatus(entry, {
      pendingDescendants,
    });
    const childSessions = Array.from(
      new Set(listSubagentRunsForController(entry.childSessionKey).map((run) => run.childSessionKey)),
    );
    const runtime = formatDurationCompact(runtimeMs);
    const label = truncateLine(resolveSubagentLabel(entry), 48);
    const task = truncateLine(entry.task.trim(), params.taskMaxChars ?? 72);
    const line = `${index}. ${label} (${resolveModelDisplay(sessionEntry, entry.model)}, ${runtime}${usageText ? `, ${usageText}` : ""}) ${status}${task.toLowerCase() !== label.toLowerCase() ? ` - ${task}` : ""}`;
    const view: SubagentListItem = {
      index,
      line,
      runId: entry.runId,
      sessionKey: entry.childSessionKey,
      label,
      task,
      status,
      pendingDescendants,
      runtime,
      runtimeMs,
      ...(childSessions.length > 0 ? { childSessions } : {}),
      model: resolveModelRef(sessionEntry) || entry.model,
      totalTokens,
      startedAt: getSubagentSessionStartedAt(entry),
      ...(entry.endedAt ? { endedAt: entry.endedAt } : {}),
    };
    index += 1;
    return view;
  };
  const active = params.runs
    .filter((entry) => isActiveSubagentRun(entry, pendingDescendantCount))
    .map((entry) => buildListEntry(entry, getSubagentSessionRuntimeMs(entry, now) ?? 0));
  const recent = params.runs
    .filter(
      (entry) =>
        !isActiveSubagentRun(entry, pendingDescendantCount) && !!entry.endedAt && (entry.endedAt ?? 0) >= recentCutoff,
    )
    .map((entry) => buildListEntry(entry, getSubagentSessionRuntimeMs(entry, entry.endedAt ?? now) ?? 0));
  return {
    total: params.runs.length,
    active,
    recent,
    text: buildListText({
      active,
      recent,
      recentMinutes: params.recentMinutes,
    }),
  };
}

/**
 * May this controller steer or stop this run? The session that spawned it
 * always may. With `descendants` reach (arc, authority by position) so may any
 * session above it, proved by the stored links and nothing else
 * (sessions/session-subtree.ts): a sibling, a session below, a session in
 * another tree, or a row whose claimed lineage is forged or stale is refused.
 */
function ensureControllerOwnsRun(params: { controller: ResolvedSubagentController; entry: SubagentRunRecord }) {
  const owner = params.entry.controllerSessionKey?.trim() || params.entry.requesterSessionKey;
  if (owner === params.controller.controllerSessionKey) {
    return undefined;
  }
  if (params.controller.reach !== "descendants") {
    return "Subagents can only control runs spawned from their own session.";
  }
  if (
    subagentControlDeps.isSessionAncestor({
      ancestorKey: params.controller.controllerSessionKey,
      sessionKey: params.entry.childSessionKey,
    })
  ) {
    return undefined;
  }
  return "A session can only control the sessions below it: the ones it spawned, and the ones they spawned in turn.";
}

async function killSubagentRun(params: {
  cfg: PlayerOneConfig;
  entry: SubagentRunRecord;
  cache: Map<string, Record<string, SessionEntry>>;
  /** Filled with the session when a turn of it is being prepared: the gateway does not hold it yet, so it is not cut. */
  starting: Set<string>;
}): Promise<{ killed: boolean; abortedRun: boolean; sessionId?: string }> {
  const childSessionKey = params.entry.childSessionKey;
  if (isSessionTurnPreparing(childSessionKey)) {
    params.starting.add(childSessionKey);
  }
  // Fenced before its turn is cut, so what the cut turn lets go of is not claimed
  // again by the delivery drain before the halt that follows is written.
  fenceSessionForHalt(childSessionKey);
  // A coding harness's running turn is cut wherever it was started from, and
  // the harness keeps its session for its manager's next message (arc: "a
  // manager can start a harness at once and stop it at once"). Asked before
  // the ended check: a harness row's state can trail its turn.
  const harnessCut = cancelGatewayHarnessTurn(childSessionKey);
  if (params.entry.endedAt && !harnessCut) {
    return { killed: false, abortedRun: false };
  }
  const resolved = resolveSessionEntryForKey({
    cfg: params.cfg,
    key: childSessionKey,
    cache: params.cache,
  });
  const sessionId = resolved.entry?.sessionId;
  // Marked killed before it is stopped: the stopped run's own end then always
  // finds the mark, and the registry keeps the kill's record rather than
  // announcing the run as "timed out" (subagent-registry.ts).
  const marked = markSubagentRunTerminated({
    runId: params.entry.runId,
    childSessionKey,
    reason: "killed",
  });
  // The gateway's stop next, the one the operator's Stop makes: the run ends
  // with a reason, is recorded as stopped rather than "LLM request failed", and
  // its chat leaves "running" at once (gateway/session-run-stop.ts). The
  // embedded abort after it reaches a run the gateway does not hold; on one it
  // did, the run's signal has already aborted and the reason stays.
  const gatewayStopped = stopGatewaySessionRuns({
    sessionKey: childSessionKey,
    stopReason: "stopped by its manager",
    abortReason: "manager_stop",
  });
  // Accepted a moment before this stop, it was cut after all: nothing of it is left to stop again.
  if (!isSessionTurnPreparing(childSessionKey)) {
    params.starting.delete(childSessionKey);
  }
  const aborted = sessionId ? abortEmbeddedPiRun(sessionId) : false;
  const cleared = clearSessionQueues([childSessionKey, sessionId]);
  if (cleared.followupCleared > 0 || cleared.laneCleared > 0) {
    logVerbose(
      `subagents control kill: cleared followups=${cleared.followupCleared} lane=${cleared.laneCleared} keys=${cleared.keys.join(",")}`,
    );
  }
  if (resolved.entry) {
    await SessionStore.update(resolved.storePath, childSessionKey, async (current) => {
      current.abortedLastRun = true;
      current.updatedAt = Date.now();
      return current;
    });
  }
  const abortedRun = aborted || harnessCut || gatewayStopped.length > 0;
  const killed = marked > 0 || abortedRun || cleared.followupCleared > 0 || cleared.laneCleared > 0;
  // `killed` also counts a run that was only marked or a queue that was only
  // cleared; `abortedRun` is a turn that was really running and was cut.
  return { killed, abortedRun, sessionId };
}

/**
 * One session's own run: the registry's run while it is live; otherwise the
 * session itself, live while a turn of it runs (a teammate turn, a later
 * message). Undefined for a session with no row.
 */
function resolveSessionOwnRun(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  sessionKey: string;
  /** The session it hangs from, for a session the registry holds no live run for. */
  controllerKey: string;
}): SubagentRunRecord | undefined {
  const { cfg, cache, sessionKey } = params;
  const registryRun = getSubagentRunByChildSessionKey(sessionKey);
  if (registryRun && !registryRun.endedAt) {
    return registryRun;
  }
  const entry = resolveSessionEntryForKey({ cfg, key: sessionKey, cache }).entry;
  return entry?.sessionId
    ? buildSpawnedSessionRunView({
        childSessionKey: sessionKey,
        controllerSessionKey: params.controllerKey,
        entry: { ...entry, sessionId: entry.sessionId },
      })
    : undefined;
}

/**
 * The run a kill stops: the one it was given, or, when that has ended, the
 * session's own later turn, a message having woken it, as the cascade finds
 * for the sessions below. Without it a kill of a woken session cut nothing,
 * and its halt then marked a session whose turn ran on.
 */
function resolveKillTarget(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  entry: SubagentRunRecord;
  controllerKey: string;
}): SubagentRunRecord {
  if (!params.entry.endedAt) {
    return params.entry;
  }
  return (
    resolveSessionOwnRun({
      cfg: params.cfg,
      cache: params.cache,
      sessionKey: params.entry.childSessionKey,
      controllerKey: params.controllerKey,
    }) ?? params.entry
  );
}

/**
 * Stop one session's own live run (`resolveSessionOwnRun`): the registry's run
 * while it is live; otherwise the session itself, whose own live run (a
 * teammate turn, a later message) is what stops.
 */
async function stopSessionOwnRun(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  sessionKey: string;
  /** The session it hangs from, for a session the registry holds no live run for. */
  controllerKey: string;
  starting: Set<string>;
  fallbackLabel?: string;
}): Promise<{ killed: boolean; abortedRun: boolean; label: string }> {
  const { cfg, cache, sessionKey } = params;
  const run = resolveSessionOwnRun(params);
  if (!run) {
    return { killed: false, abortedRun: false, label: params.fallbackLabel ?? sessionKey };
  }
  const stopped = await killSubagentRun({ cfg, entry: run, cache, starting: params.starting });
  return { killed: stopped.killed, abortedRun: stopped.abortedRun, label: resolveSubagentLabel(run) };
}

async function cascadeKillChildren(params: {
  cfg: PlayerOneConfig;
  parentChildSessionKey: string;
  cache: Map<string, Record<string, SessionEntry>>;
  starting: Set<string>;
  seenChildSessionKeys?: Set<string>;
  /** Told each session whose live run this actually stopped. */
  onStopped?: (sessionKey: string) => void;
}): Promise<{ killed: number; labels: string[]; keys: string[] }> {
  const childRuns = listSubagentRunsForController(params.parentChildSessionKey);
  const seenChildSessionKeys = params.seenChildSessionKeys ?? new Set<string>();
  let killed = 0;
  const labels: string[] = [];
  // The sessions this stopped, as against those it only passed: a run that
  // had ended is passed, and its session may be working again.
  const keys: string[] = [];

  for (const run of childRuns) {
    const childKey = run.childSessionKey?.trim();
    if (!childKey || seenChildSessionKeys.has(childKey)) {
      continue;
    }
    seenChildSessionKeys.add(childKey);

    if (!run.endedAt) {
      const stopResult = await killSubagentRun({
        cfg: params.cfg,
        entry: run,
        cache: params.cache,
        starting: params.starting,
      });
      keys.push(childKey);
      if (stopResult.killed) {
        killed += 1;
        labels.push(resolveSubagentLabel(run));
        params.onStopped?.(childKey);
      }
    }

    const cascade = await cascadeKillChildren({
      cfg: params.cfg,
      parentChildSessionKey: childKey,
      cache: params.cache,
      starting: params.starting,
      seenChildSessionKeys,
      onStopped: params.onStopped,
    });
    killed += cascade.killed;
    labels.push(...cascade.labels);
    keys.push(...cascade.keys);
  }

  return { killed, labels, keys };
}

/**
 * Everything below one session, of every kind (session-branch-stop.ts): the
 * registry's cascade above, then what it never reached, such as a helper
 * started through the teammate tool and anything below one.
 */
function stopBranchBelow(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  cache: Map<string, Record<string, SessionEntry>>;
  seen: Set<string>;
  stopped: Set<string>;
  starting: Set<string>;
  /** Told each session whose live run this actually stopped. */
  onStopped?: (sessionKey: string) => void;
}): Promise<BranchStopResult> {
  const { cfg, cache, onStopped, starting } = params;
  return stopSessionBranch({
    sessionKey: params.sessionKey,
    seen: params.seen,
    stopped: params.stopped,
    deps: {
      stopRegistryBelow: (sessionKey, seen) =>
        cascadeKillChildren({
          cfg,
          parentChildSessionKey: sessionKey,
          cache,
          starting,
          seenChildSessionKeys: seen,
          onStopped,
        }),
      stopSession: async (node) => {
        const stopped = await stopSessionOwnRun({
          cfg,
          cache,
          sessionKey: node.key,
          controllerKey: node.parentKey ?? params.sessionKey,
          starting,
          ...(node.label ? { fallbackLabel: node.label } : {}),
        });
        if (stopped.killed) {
          onStopped?.(node.key);
        }
        return { killed: stopped.killed, label: stopped.label };
      },
    },
  });
}

/**
 * After a manager's stop, keep the branch stopped (session-branch-halt.ts):
 * every session in it, idle ones included, is quieted (its own wakes removed,
 * its inputs queued before the halt dropped, its lock queues left) and told
 * who stopped it and who resumes it. Runs whether or not a run was live: the halted manager in arc
 * run 1 was idle, and its timer undid the stop.
 */
async function haltStoppedBranch(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  sessionKey: string;
  includeSelf: boolean;
  /** A kill named the session: it is halted, idle or not, so its position can be taken over by its label. */
  endsSelf?: boolean;
  /** A kill `alone`: only the session is halted, and the sessions below it carry on. */
  alone?: boolean;
  /** The session that stopped it; absent for the operator's own kill. */
  stopperKey?: string;
  /** The sessions whose live run this stop ended; a finished session with nothing pending is left. */
  stopped: ReadonlySet<string>;
}): Promise<BranchHaltResult> {
  const nameOf = (key: string) =>
    resolveSessionEntryForKey({ cfg: params.cfg, key, cache: params.cache }).entry?.label?.trim() || undefined;
  const result = await haltSessionBranch({
    sessionKey: params.sessionKey,
    includeSelf: params.includeSelf,
    ...(params.endsSelf ? { endsSelf: true } : {}),
    ...(params.alone ? { alone: true } : {}),
    stopperKey: params.stopperKey,
    targetManagerKey: resolveManagerKey(params),
    stoppedAtMs: Date.now(),
    stopped: params.stopped,
    deps: {
      markHalted: async (key, halt) => {
        const { storePath, entry } = resolveSessionEntryForKey({ cfg: params.cfg, key, cache: params.cache });
        if (!entry) {
          return;
        }
        await SessionStore.update(storePath, key, async (current) => {
          current.haltedAt = halt.haltedAt;
          current.haltedBy = halt.haltedBy;
          // A halted session waits for nothing: its cooldown wake went with its other wakes (#1211 review P1-1).
          if (current.waiting || current.status === "waiting") {
            current.waiting = undefined;
            current.status = "killed";
          }
          if (halt.wakes?.length) {
            current.haltedWakes = [...(current.haltedWakes ?? []), ...halt.wakes];
          }
          if (halt.inputs?.length) {
            current.haltedInputs = keptHaltedInputs(current.haltedInputs ?? [], halt.inputs);
          }
          return current;
        });
      },
      quiet: quietGatewaySession,
      markBackgroundCommands: markerForOneHalt(),
      leaveLockQueues,
      giveUpUnstartedLocks,
      cancelRunNotices: (key) => cancelSessionRunNotices(key, "run_terminated"),
      recordStop: recordGatewaySessionStop,
      // Not awaited: the line queues behind the manager's own run, which a stop does not wait for.
      tellManager: async (stopped) => {
        void noticeHaltedSessionStopped(stopped);
      },
      nameOf,
    },
  });
  // A halt ends the seat keys made for the sessions it walked, idle ones the
  // halt left included: a harness session's endpoint key stops with its
  // session. The gate also refuses a seat key while a halt stands on its
  // session, should this miss one.
  for (const key of new Set([...result.halted, ...result.left, ...result.failed])) {
    await endSeatKeysOfSession(key, "halted");
    // And a harness's adapter process it keeps between turns: on a paired computer a process stream, which counts
    // against that computer's cap until it ends (mai, 1 Dec 2026). The session resumes at its next message.
    endGatewayHarnessProcesses(key);
  }
  // Backstop for halted or failed sessions in the walked branch (already-revoked
  // rows from `cancelRunNotices` above are a no-op). Sessions in `result.left`
  // had nothing pending and stay un-halted, so they are never revoked here (T-1212).
  for (const key of new Set([...result.halted, ...result.failed])) {
    cancelSessionRunNotices(key, "run_terminated");
  }
  return result;
}

/** The session that manages `sessionKey`: its run's controller, else the session that spawned it. */
function resolveManagerKey(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  sessionKey: string;
}): string | undefined {
  const run = getSubagentRunByChildSessionKey(params.sessionKey);
  const fromRun = run?.controllerSessionKey?.trim() || run?.requesterSessionKey?.trim();
  if (fromRun) {
    return fromRun;
  }
  const entry = resolveSessionEntryForKey({ cfg: params.cfg, key: params.sessionKey, cache: params.cache }).entry;
  return leadKeyOf(entry) ?? undefined;
}

/**
 * What a stop says about the wakes its halt removed; empty when none. A
 * session's own wakes are its timers, repeating ones included, and the one-shot
 * tasks it scheduled (session-wakes.ts). Arc run 3 printed "one-shot timers"
 * when a repeating timer had gone too, and the main chat spent a turn checking.
 */
function describeWakesRemoved(count: number): string {
  return count > 0
    ? ` Removed ${count} pending wake${count === 1 ? "" : "s"} (timers and scheduled tasks) the stopped sessions had set.`
    : "";
}

/** What a stop says about the background commands its halt ended; empty when none. */
function describeCommandsEnded(count: number): string {
  return count > 0
    ? ` Ended ${count} background command${count === 1 ? "" : "s"} the stopped sessions had started.`
    : "";
}

/**
 * What a stop says about the background commands its halt could not end;
 * empty when none. They are still running, or a process left its group.
 */
function describeCommandsNotEnded(processIds: readonly string[]): string {
  const count = processIds.length;
  return count > 0
    ? ` Could not end ${count} background command${count === 1 ? "" : "s"} (${processIds.join(", ")}); ${count === 1 ? "it" : "they"} may still be running.`
    : "";
}

/** A halted session as the kill result names it: its label, why, and the wakes removed. */
type HaltedSessionReport = { label: string; why: string[]; wakesRemoved: number };
type HeldLockReport = { resource: string; claimId: string; sessionKey: string; label: string };

const MAX_HALTED_NAMED = 8;

/**
 * Each session the halt marked, by label and why (arc run 4: the main chat
 * could not tell the idle manager was halted, and named the wrong session as
 * the one whose timer was removed).
 */
function describeHalted(sessions: readonly HaltedSessionReport[]): string {
  if (sessions.length === 0) {
    return "";
  }
  const named = sessions.slice(0, MAX_HALTED_NAMED).map((session) => {
    const why = session.why.map((reason) =>
      reason === "timer" ? `${session.wakesRemoved} wake${session.wakesRemoved === 1 ? "" : "s"} removed` : reason,
    );
    return `${quoteSessionName(session.label)} (${why.join(", ")})`;
  });
  const more = sessions.length > MAX_HALTED_NAMED ? `; and ${sessions.length - MAX_HALTED_NAMED} more` : "";
  return ` Halted ${named.join("; ")}${more}.`;
}

/** The sessions whose turn was being prepared as they were stopped, by label. */
function startingLabels(params: {
  cfg: PlayerOneConfig;
  cache: Map<string, Record<string, SessionEntry>>;
  starting: ReadonlySet<string>;
}): string[] {
  return [...params.starting].map(
    (key) => resolveSessionEntryForKey({ cfg: params.cfg, key, cache: params.cache }).entry?.label?.trim() || key,
  );
}

/** What a stop says about the turns it came too early to cut; empty when none. */
function describeStillStarting(labels: readonly string[]): string {
  if (labels.length === 0) {
    return "";
  }
  const named = labels
    .slice(0, MAX_HALTED_NAMED)
    .map((label) => quoteSessionName(label))
    .join(", ");
  const more = labels.length > MAX_HALTED_NAMED ? ` and ${labels.length - MAX_HALTED_NAMED} more` : "";
  return ` A turn of ${named}${more} is still starting and could not be cut: stop ${labels.length === 1 ? "it" : "them"} again in a moment.`;
}

function heldLocksOfHalted(halted: BranchHaltResult["haltedSessions"]): {
  locks: HeldLockReport[];
  unreadable?: true;
} {
  if (halted.length === 0) {
    return { locks: [] };
  }
  const byKey = new Map(halted.map((s) => [s.sessionKey.toLowerCase(), s.label ?? s.sessionKey]));
  const now = lockNow();
  try {
    return {
      locks: listActiveLocksForResource()
        .filter((row) => row.state === "held" && row.expiresAt > now && byKey.has(row.sessionKey.toLowerCase()))
        .map((row) => ({
          resource: row.resource,
          claimId: row.id,
          sessionKey: row.sessionKey,
          label: byKey.get(row.sessionKey.toLowerCase()) ?? row.sessionKey,
        })),
    };
  } catch {
    return { locks: [], unreadable: true };
  }
}

function describeHeldLocks(locks: readonly HeldLockReport[], unreadable?: true): string {
  if (unreadable) {
    return ' Could not read which locks the stopped sessions still hold; check with lock(action:"status").';
  }
  if (locks.length === 0) {
    return "";
  }
  const named = locks.map((lock) => `${lock.resource} (${quoteSessionName(lock.label)}, claim_id ${lock.claimId})`);
  return ` Locks still held: ${named.join(", ")}. Stopping a session doesn't end work it started on another machine. Once nothing of it runs there, free the lock with lock(action:"release", resource:..., claim_id:...).`;
}

/** The halt's own report, as fields: absent when it removed and ended nothing. */
function haltReport(
  halted: BranchHaltResult,
  stillStarting: string[],
): {
  halted?: HaltedSessionReport[];
  /** The sessions with a turn that was still starting and could not be cut, by label; absent when none. */
  stillStarting?: string[];
  wakesRemoved?: number;
  commandsEnded?: number;
  commandsNotEnded?: string[];
  heldLocks?: HeldLockReport[];
  heldLocksUnreadable?: true;
} {
  const { locks: heldLocks, unreadable: heldLocksUnreadable } = heldLocksOfHalted(halted.haltedSessions);
  return {
    ...(halted.haltedSessions.length > 0
      ? {
          halted: halted.haltedSessions.map((session) => ({
            label: session.label ?? session.sessionKey,
            why: session.why,
            wakesRemoved: session.wakesRemoved,
          })),
        }
      : {}),
    ...(stillStarting.length > 0 ? { stillStarting } : {}),
    ...(halted.wakesRemoved > 0 ? { wakesRemoved: halted.wakesRemoved } : {}),
    ...(halted.commandsEnded > 0 ? { commandsEnded: halted.commandsEnded } : {}),
    ...(halted.commandsNotEnded.length > 0 ? { commandsNotEnded: halted.commandsNotEnded } : {}),
    ...(heldLocks.length > 0 ? { heldLocks } : {}),
    ...(heldLocksUnreadable ? { heldLocksUnreadable } : {}),
  };
}

/** The halt's own report, as words: a kill's text and a kill-all's say the same. */
export function describeHalt(halted: ReturnType<typeof haltReport>): string {
  return (
    describeHalted(halted.halted ?? []) +
    describeStillStarting(halted.stillStarting ?? []) +
    describeWakesRemoved(halted.wakesRemoved ?? 0) +
    describeCommandsEnded(halted.commandsEnded ?? 0) +
    describeCommandsNotEnded(halted.commandsNotEnded ?? []) +
    describeHeldLocks(halted.heldLocks ?? [], halted.heldLocksUnreadable)
  );
}

const REPLACE_BY_LABEL_NOTE =
  " To replace a killed session, start a new one with the same label (teammate action=start): it takes over its position.";

/** What a kill `alone` says: the sessions below carry on, and come under the replacement. */
const KILLED_ALONE_NOTE = " The sessions below it carry on and still report to it.";
const REPLACE_ALONE_NOTE =
  " Start its replacement now, with the same label (teammate action=start): it takes over its position, and the sessions below it come under the new one. Until then, what they send goes to the halted one.";

/**
 * What a kill tells a manager about replacing what it stopped: the label is the
 * position, and a session started under it takes the position over from the
 * stopped one (`team-chat/label-takeover.ts`). Only a caller whose reach is
 * `descendants` may take a position over, so a narrowed one is told nothing
 * that its start would then refuse.
 */
export function describeReplacement(reach: SubagentReach | undefined, alone = false): string {
  if (reach !== "descendants") {
    return "";
  }
  return alone ? REPLACE_ALONE_NOTE : REPLACE_BY_LABEL_NOTE;
}

/** What a stop says about what it left running below; empty when nothing. */
export function describeBranchStopGaps(gaps: { failed?: readonly string[] }): string {
  const failed = gaps.failed ?? [];
  return failed.length > 0
    ? ` Could not stop ${failed.length} session${failed.length === 1 ? "" : "s"} below (${failed.join(", ")}); try stopping ${failed.length === 1 ? "it" : "them"} again.`
    : "";
}

export async function killAllControlledSubagentRuns(params: {
  cfg: PlayerOneConfig;
  controller: ResolvedSubagentController;
  runs: SubagentRunRecord[];
}) {
  if (params.controller.controlScope !== "children") {
    return {
      status: "forbidden" as const,
      error: "Leaf subagents cannot control other sessions.",
      killed: 0,
      labels: [],
    };
  }
  const cache = new Map<string, Record<string, SessionEntry>>();
  const handled = new Set<string>();
  const stopped = new Set<string>();
  const starting = new Set<string>();
  // The sessions whose live run this actually stopped: only their subtrees are
  // halted, not every helper this session ever started (arc lane F review,
  // finding 1).
  const stoppedRuns = new Set<string>();
  const killedLabels: string[] = [];
  let killed = 0;
  // This session's own live runs first, as before.
  for (const entry of params.runs) {
    const childKey = entry.childSessionKey?.trim();
    if (!childKey || handled.has(childKey)) {
      continue;
    }
    handled.add(childKey);
    if (!entry.endedAt) {
      const stopResult = await killSubagentRun({
        cfg: params.cfg,
        entry,
        cache,
        starting,
      });
      stopped.add(childKey);
      if (stopResult.killed) {
        killed += 1;
        killedLabels.push(resolveSubagentLabel(entry));
        stoppedRuns.add(childKey);
      }
    }
  }
  // Then everything below this session in one branch stop: one read of the
  // tree below, not one per run it owns, finished ones included (adversarial
  // review of lane A, finding 10). The registry's walk from here passes its
  // own runs, now ended, and goes on below each.
  const controllerKey = params.controller.controllerSessionKey;
  const cascade = await stopBranchBelow({
    cfg: params.cfg,
    sessionKey: controllerKey,
    cache,
    seen: new Set([controllerKey]),
    stopped,
    starting,
    onStopped: (key) => stoppedRuns.add(key),
  });
  // The emergency brake halts everything below, as a targeted kill halts its
  // branch: a session whose run this stopped and everything above it, and any
  // session with a wake, a queued input or a background command of its own,
  // an idle manager waiting on its own timer among them (arc skills review,
  // must-fix 1). A helper that ended with nothing pending is left as it was.
  const halted = await haltStoppedBranch({
    cfg: params.cfg,
    cache,
    sessionKey: controllerKey,
    includeSelf: false,
    stopperKey: controllerKey,
    stopped: stoppedRuns,
  });
  return {
    status: "ok" as const,
    killed: killed + cascade.killed,
    labels: [...killedLabels, ...cascade.labels],
    failed: cascade.failed.length > 0 ? cascade.failed : undefined,
    ...haltReport(halted, startingLabels({ cfg: params.cfg, cache, starting })),
  };
}

/**
 * What stopping one controlled session reports. Every outcome carries every
 * field, so a caller can read one without narrowing (the subagents tool does)
 * or narrow on `status` (the /subagents command does). Explicit because an
 * inferred union of these object literals stops being normalised once one of
 * them spreads an optional field (`wakesRemoved`), and the callers' reads then
 * failed to compile (mai deploy of 5968d31964).
 */
type ControlledKillFields = {
  runId: string;
  sessionKey: string;
  label?: string;
  cascadeKilled?: number;
  cascadeLabels?: string[];
  cascadeFailed?: string[];
  /** The pending wakes the halt removed; absent when none. */
  wakesRemoved?: number;
  /** The sessions the halt marked, each with why; absent when none. */
  halted?: HaltedSessionReport[];
  /** The sessions with a turn that was still starting and could not be cut, by label; absent when none. */
  stillStarting?: string[];
  /** The background commands the halt ended; absent when none. */
  commandsEnded?: number;
  /** The process ids of those it could not end; absent when none. */
  commandsNotEnded?: string[];
  heldLocks?: HeldLockReport[];
  heldLocksUnreadable?: true;
  error?: string;
  text?: string;
};

export type ControlledKillResult =
  | (ControlledKillFields & { status: "forbidden"; error: string })
  | (ControlledKillFields & { status: "done" | "ok"; label: string; text: string });

export async function killControlledSubagentRun(params: {
  cfg: PlayerOneConfig;
  controller: ResolvedSubagentController;
  entry: SubagentRunRecord;
  /**
   * Halt the named session only: nothing below it is stopped or halted, so its
   * reports carry on and come under the session that takes its position over
   * by its label (`team-chat/position-reports.ts`).
   */
  alone?: boolean;
}): Promise<ControlledKillResult> {
  const ownershipError = ensureControllerOwnsRun({
    controller: params.controller,
    entry: params.entry,
  });
  if (ownershipError) {
    return {
      status: "forbidden" as const,
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error: ownershipError,
    };
  }
  if (params.controller.controlScope !== "children") {
    return {
      status: "forbidden" as const,
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error: "Leaf subagents cannot control other sessions.",
    };
  }
  const killCache = new Map<string, Record<string, SessionEntry>>();
  const starting = new Set<string>();
  const stopResult = await killSubagentRun({
    cfg: params.cfg,
    entry: resolveKillTarget({
      cfg: params.cfg,
      cache: killCache,
      entry: params.entry,
      controllerKey: params.controller.controllerSessionKey,
    }),
    cache: killCache,
    starting,
  });
  const seenChildSessionKeys = new Set<string>();
  const targetChildKey = params.entry.childSessionKey?.trim();
  if (targetChildKey) {
    seenChildSessionKeys.add(targetChildKey);
  }
  // The sessions whose live run this stop ended: they and what is above them
  // are halted, and a finished session below with nothing pending is left.
  // The killed session itself is halted, idle or not (`endsSelf`).
  const stoppedRuns = new Set<string>(stopResult.killed ? [params.entry.childSessionKey] : []);
  const alone = params.alone === true;
  const cascade: BranchStopResult = alone
    ? { killed: 0, labels: [], failed: [] }
    : await stopBranchBelow({
        cfg: params.cfg,
        sessionKey: params.entry.childSessionKey,
        cache: killCache,
        seen: seenChildSessionKeys,
        stopped: new Set([params.entry.childSessionKey]),
        starting,
        onStopped: (key) => stoppedRuns.add(key),
      });
  const halted = await haltStoppedBranch({
    cfg: params.cfg,
    cache: killCache,
    sessionKey: params.entry.childSessionKey,
    includeSelf: true,
    endsSelf: true,
    ...(alone ? { alone: true } : {}),
    stopperKey: params.controller.controllerSessionKey,
    stopped: stoppedRuns,
  });
  const cascadeFailed = cascade.failed.length > 0 ? cascade.failed : undefined;
  const report = haltReport(halted, startingLabels({ cfg: params.cfg, cache: killCache, starting }));
  const skippedText = describeBranchStopGaps(cascade) + describeHalt(report);
  // A coding harness keeps its own session and is never taken over by label
  // (`team-chat/label-holder.ts`), so its kill says nothing of replacing it.
  const harness = Boolean(
    resolveSessionEntryForKey({ cfg: params.cfg, key: params.entry.childSessionKey, cache: killCache }).entry?.acp,
  );
  const replacement = harness ? "" : describeReplacement(params.controller.reach, alone);
  const carriesOn = alone ? KILLED_ALONE_NOTE : "";
  if (!stopResult.killed && cascade.killed === 0) {
    const label = resolveSubagentLabel(params.entry);
    // No turn was cut, but the halt ended the session all the same, so its
    // position can be taken over; unless the halt failed on it.
    const ended = halted.halted.includes(params.entry.childSessionKey);
    const ownStarting = starting.has(params.entry.childSessionKey);
    return {
      status: "done" as const,
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      label,
      cascadeFailed,
      ...report,
      text: ended
        ? `${label} had no turn running${ownStarting ? " yet" : ""}.${skippedText}${carriesOn}${replacement}`
        : `${label} ${ownStarting ? "had no turn running yet" : "is already finished"}.${skippedText}`,
    };
  }
  const cascadeText = cascade.killed > 0 ? ` (+ ${cascade.killed} descendant${cascade.killed === 1 ? "" : "s"})` : "";
  return {
    status: "ok" as const,
    runId: params.entry.runId,
    sessionKey: params.entry.childSessionKey,
    label: resolveSubagentLabel(params.entry),
    cascadeKilled: cascade.killed,
    cascadeLabels: cascade.killed > 0 ? cascade.labels : undefined,
    cascadeFailed,
    ...report,
    text:
      (stopResult.killed
        ? `killed ${resolveSubagentLabel(params.entry)}${alone ? " alone" : cascadeText}.${skippedText}`
        : `killed ${cascade.killed} descendant${cascade.killed === 1 ? "" : "s"} of ${resolveSubagentLabel(params.entry)}.${skippedText}`) +
      carriesOn +
      replacement,
  };
}

/**
 * A session the registry never held (a teammate's start, a session a later
 * message woke) as a run a controller can stop: its own row as a view under its
 * lead, so the controller's reach decides whether it may (`ensureControllerOwnsRun`)
 * as it does for a registry run. Undefined for a session with no row or no lead.
 */
export function sessionRunViewForKey(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
}): SubagentRunRecord | undefined {
  const entry = resolveSessionEntryForKey({ cfg: params.cfg, key: params.sessionKey, cache: new Map() }).entry;
  const lead = leadKeyOf(entry);
  return entry?.sessionId && lead
    ? buildSpawnedSessionRunView({
        childSessionKey: params.sessionKey,
        controllerSessionKey: lead,
        entry: { ...entry, sessionId: entry.sessionId },
      })
    : undefined;
}

export function checkStoppedSessionLockRelease(params: {
  cfg: PlayerOneConfig;
  callerSessionKey: string;
  targetSessionKey: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
}): "ok" | "forbidden" | "active" {
  const resolved = resolveSubagentController({
    cfg: params.cfg,
    agentSessionKey: params.callerSessionKey,
    callerRunId: params.runId,
  });
  const reach = resolveSubagentReach({
    sessionKey: resolved.controllerSessionKey,
    sandboxed: params.sandboxed,
    runId: params.runId,
    senderIsOwner: params.senderIsOwner,
  });
  const entry = resolveSessionEntryForKey({ cfg: params.cfg, key: params.targetSessionKey, cache: new Map() }).entry;
  if (
    resolved.controlScope !== "children" ||
    !entry ||
    !subagentControlDeps.isSessionAncestor({
      ancestorKey: resolved.controllerSessionKey,
      sessionKey: params.targetSessionKey,
    }) ||
    (reach !== "descendants" && leadKeyOf(entry)?.toLowerCase() !== resolved.controllerSessionKey.toLowerCase())
  ) {
    return "forbidden";
  }
  const registryRun = getSubagentRunByChildSessionKey(params.targetSessionKey);
  if (
    typeof entry.haltedAt !== "number" ||
    (registryRun && !registryRun.endedAt) ||
    isSessionRunActive(params.targetSessionKey, entry, true)
  ) {
    return "active";
  }
  return "ok";
}

export async function killSubagentRunAdmin(params: { cfg: PlayerOneConfig; sessionKey: string }) {
  const targetSessionKey = params.sessionKey.trim();
  if (!targetSessionKey) {
    return { found: false as const, killed: false };
  }
  const entry = getSubagentRunByChildSessionKey(targetSessionKey);
  if (!entry) {
    // A session the registry never held (a teammate's start, a later message's
    // turn) is killed by its key, as a kill ends a session it names: its turn
    // cut, its branch stopped, and it halted whether or not a turn ran, so its
    // position can be taken over. Answering "not found" left a running worker
    // running (roll 103) and an idle one as it was.
    // Only a session below another one (a start, a spawn): a top-level chat is
    // the operator's own, and is stopped with the operator's Stop, not halted here.
    const row = resolveSessionEntryForKey({ cfg: params.cfg, key: targetSessionKey, cache: new Map() }).entry;
    if (!leadKeyOf(row)) {
      return { found: false as const, killed: false };
    }
    const stopped = await stopSessionByKey({ cfg: params.cfg, sessionKey: targetSessionKey, endsSelf: true });
    return {
      found: true as const,
      killed: stopped.abortedRun || stopped.cascadeKilled > 0,
      ended: stopped.ended,
      cascadeKilled: stopped.cascadeKilled,
      ...(stopped.cascadeFailed ? { cascadeFailed: stopped.cascadeFailed } : {}),
      ...(stopped.halted ? { halted: stopped.halted } : {}),
      ...(stopped.stillStarting ? { stillStarting: stopped.stillStarting } : {}),
      ...(stopped.wakesRemoved ? { wakesRemoved: stopped.wakesRemoved } : {}),
    };
  }

  const killCache = new Map<string, Record<string, SessionEntry>>();
  const starting = new Set<string>();
  const stopResult = await killSubagentRun({
    cfg: params.cfg,
    entry: resolveKillTarget({
      cfg: params.cfg,
      cache: killCache,
      entry,
      controllerKey: entry.controllerSessionKey ?? entry.requesterSessionKey,
    }),
    cache: killCache,
    starting,
  });
  const seenChildSessionKeys = new Set<string>([targetSessionKey]);
  const stoppedRuns = new Set<string>(stopResult.killed ? [targetSessionKey] : []);
  const cascade = await stopBranchBelow({
    cfg: params.cfg,
    sessionKey: targetSessionKey,
    cache: killCache,
    seen: seenChildSessionKeys,
    stopped: new Set([targetSessionKey]),
    starting,
    onStopped: (key) => stoppedRuns.add(key),
  });
  const halted = await haltStoppedBranch({
    cfg: params.cfg,
    cache: killCache,
    sessionKey: targetSessionKey,
    includeSelf: true,
    endsSelf: true,
    stopped: stoppedRuns,
  });

  return {
    found: true as const,
    killed: stopResult.killed || cascade.killed > 0,
    // The session itself was halted: ended, though no turn of it was running.
    ended: halted.halted.includes(targetSessionKey),
    runId: entry.runId,
    sessionKey: entry.childSessionKey,
    cascadeKilled: cascade.killed,
    cascadeLabels: cascade.killed > 0 ? cascade.labels : undefined,
    cascadeFailed: cascade.failed.length > 0 ? cascade.failed : undefined,
    ...haltReport(halted, startingLabels({ cfg: params.cfg, cache: killCache, starting })),
  };
}

/** What stopping one session by its key reports (`stopSessionByKey`). */
export type SessionKeyStopResult = {
  /** A turn of the session itself was running and was cut, a coding harness's included. */
  abortedRun: boolean;
  /** The session itself was halted, which `endsSelf` makes of an idle one too. */
  ended: boolean;
  /** The sessions below it whose live run was stopped. */
  cascadeKilled: number;
  cascadeFailed?: string[];
} & ReturnType<typeof haltReport>;

/**
 * The brake, for a caller that names a session by key and is not asked who it
 * is to that session (`worker_cancel`, whose authority is the worker ledger):
 * what `kill` does to a run, in the same three steps. The session's own turn
 * is cut whichever kind of turn it is, a registry run or a later message's;
 * everything below it stops; and the branch is halted, so the wakes, queued
 * inputs and background commands of what was stopped do not start it again,
 * and each halted session is told who stopped it. The session is kept.
 *
 * A session with nothing running and nothing pending is left as it was.
 */
export async function stopSessionByKey(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** The session that asked; absent, the halt names the operator. */
  stopperKey?: string;
  /** A kill: the session is halted though nothing of it was running, so its label can be taken over. */
  endsSelf?: boolean;
}): Promise<SessionKeyStopResult> {
  const { cfg } = params;
  const sessionKey = params.sessionKey.trim();
  const cache = new Map<string, Record<string, SessionEntry>>();
  const starting = new Set<string>();
  const own = await stopSessionOwnRun({
    cfg,
    cache,
    sessionKey,
    controllerKey: resolveManagerKey({ cfg, cache, sessionKey }) ?? params.stopperKey ?? sessionKey,
    starting,
  });
  const stoppedRuns = new Set<string>(own.killed ? [sessionKey] : []);
  const cascade = await stopBranchBelow({
    cfg,
    sessionKey,
    cache,
    seen: new Set([sessionKey]),
    stopped: new Set([sessionKey]),
    starting,
    onStopped: (key) => stoppedRuns.add(key),
  });
  const halted = await haltStoppedBranch({
    cfg,
    cache,
    sessionKey,
    includeSelf: true,
    ...(params.endsSelf ? { endsSelf: true } : {}),
    stopperKey: params.stopperKey,
    stopped: stoppedRuns,
  });
  return {
    abortedRun: own.abortedRun,
    ended: halted.halted.includes(sessionKey),
    cascadeKilled: cascade.killed,
    ...(cascade.failed.length > 0 ? { cascadeFailed: cascade.failed } : {}),
    ...haltReport(halted, startingLabels({ cfg, cache, starting })),
  };
}

/**
 * Who a steer or a message from a controlling session is from. Without it the
 * turn carried no sender, so a halted session's own manager could not resume
 * it by steering (arc lane F review, re-check 2), and the gateway took the
 * message for the operator's.
 */
function controllerInputProvenance(
  controller: ResolvedSubagentController,
  targetSessionKey: string,
  cfg: PlayerOneConfig,
): InputProvenance {
  const origin = controller.callerTurnOrigin ?? readRunTurnOrigin(controller.callerRunId);
  return {
    kind: "inter_session",
    sourceSessionKey: controller.callerSessionKey,
    sourceChannel: INTERNAL_MESSAGE_CHANNEL,
    sourceTool: "subagents",
    // Where the controller's turn came from, carried to the turn it starts.
    ...turnProvenanceStamp(origin),
    // And, to a coding harness, the controller as its driver, for the door's inside rule.
    ...harnessDriverStamp(controller.callerSessionKey, targetSessionKey, cfg),
  };
}

export async function steerControlledSubagentRun(params: {
  cfg: PlayerOneConfig;
  controller: ResolvedSubagentController;
  entry: SubagentRunRecord;
  message: string;
}): Promise<
  | {
      status: "forbidden" | "done" | "rate_limited" | "error";
      runId?: string;
      sessionKey: string;
      sessionId?: string;
      error?: string;
      text?: string;
    }
  | {
      status: "accepted";
      runId: string;
      sessionKey: string;
      sessionId?: string;
      /** `restart`: the run was cut and started again on the message; `joined`: a harness took it into its running turn. */
      mode: "restart" | "joined";
      label: string;
      text: string;
    }
> {
  const ownershipError = ensureControllerOwnsRun({
    controller: params.controller,
    entry: params.entry,
  });
  if (ownershipError) {
    return {
      status: "forbidden",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error: ownershipError,
    };
  }
  if (params.controller.controlScope !== "children") {
    return {
      status: "forbidden",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error: "Leaf subagents cannot control other sessions.",
    };
  }
  if (params.entry.endedAt) {
    return {
      status: "done",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      text: `${resolveSubagentLabel(params.entry)} is already finished.`,
    };
  }
  if (params.controller.callerSessionKey === params.entry.childSessionKey) {
    return {
      status: "forbidden",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error: "Subagents cannot steer themselves.",
    };
  }

  const rateKey = `${params.controller.callerSessionKey}:${params.entry.childSessionKey}`;
  if (process.env.VITEST !== "true") {
    const now = Date.now();
    const lastSentAt = steerRateLimit.get(rateKey) ?? 0;
    if (now - lastSentAt < STEER_RATE_LIMIT_MS) {
      return {
        status: "rate_limited",
        runId: params.entry.runId,
        sessionKey: params.entry.childSessionKey,
        error: "Steer rate limit exceeded. Wait a moment before sending another steer.",
      };
    }
    steerRateLimit.set(rateKey, now);
  }

  // A coding harness takes the message into its running turn, never cut (`acp/harness-steer.ts`): what the turn was
  // doing goes on, its subagents and running commands included. One that cannot is restarted on it, as before.
  const joined = await steerIntoHarnessTurn({
    cfg: params.cfg,
    sessionKey: params.entry.childSessionKey,
    text: params.message,
    clientMessageId: `steer:${crypto.randomUUID()}`,
    inputProvenance: controllerInputProvenance(params.controller, params.entry.childSessionKey, params.cfg),
  });
  // The harness agent's account takes only a person's own chat (A-1127-11): a controller's steer is refused, and the
  // running turn is left as it was, never cut for a restart that would be refused too.
  if (joined === "agent-use-off") {
    return {
      status: "forbidden",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      error:
        (await harnessAgentUseRefusal({ sessionKey: params.entry.childSessionKey, origin: { passedOn: true } })) ??
        "This harness agent's account does not let agents give it work.",
    };
  }
  if (joined === "injected") {
    return {
      status: "accepted",
      runId: params.entry.runId,
      sessionKey: params.entry.childSessionKey,
      mode: "joined",
      label: resolveSubagentLabel(params.entry),
      text: `steered ${resolveSubagentLabel(params.entry)}: the message joined its running turn.`,
    };
  }

  markSubagentRunForSteerRestart(params.entry.runId);

  const targetSession = resolveSessionEntryForKey({
    cfg: params.cfg,
    key: params.entry.childSessionKey,
    cache: new Map<string, Record<string, SessionEntry>>(),
  });
  const sessionId =
    typeof targetSession.entry?.sessionId === "string" && targetSession.entry.sessionId.trim()
      ? targetSession.entry.sessionId.trim()
      : undefined;

  const idempotencyKey = crypto.randomUUID();
  // Before the cut, which frees the session: the steer is what it reads next, not the oldest message in its queue.
  const letQueueGo = holdQueueForSteerRestart(params.entry.childSessionKey, idempotencyKey);
  // Harness turns wait in the ACP manager's queue without a lane record, and the steer's own prompt cuts a running
  // harness turn; calling the gateway stopper here would abort waiting harness turns.
  if (!targetSession.entry?.acp) {
    stopGatewaySessionRuns({
      sessionKey: params.entry.childSessionKey,
      stopReason: "restarted by steer",
      abortReason: "superseded",
      // Leave lane-queued turns unaborted so `clearSessionQueues({ forRestart: true })` gives them back to the queue.
      skipQueuedRuns: true,
    });
  }
  if (sessionId) {
    abortEmbeddedPiRun(sessionId);
  }
  const cleared = clearSessionQueues([params.entry.childSessionKey, sessionId], { forRestart: true });
  if (cleared.followupCleared > 0 || cleared.laneCleared > 0) {
    logVerbose(
      `subagents control steer: cleared followups=${cleared.followupCleared} lane=${cleared.laneCleared} keys=${cleared.keys.join(",")}`,
    );
  }

  try {
    await subagentControlDeps.callGateway({
      method: "agent.wait",
      params: {
        runId: params.entry.runId,
        timeoutMs: STEER_ABORT_SETTLE_TIMEOUT_MS,
      },
      timeoutMs: STEER_ABORT_SETTLE_TIMEOUT_MS + 2_000,
    });
  } catch {
    // Continue even if wait fails; steer should still be attempted.
  }

  let runId: string = idempotencyKey;
  try {
    const response = await subagentControlDeps.callGateway<{ runId: string }>({
      method: "agent",
      params: {
        message: params.message,
        sessionKey: params.entry.childSessionKey,
        sessionId,
        idempotencyKey,
        deliver: false,
        channel: INTERNAL_MESSAGE_CHANNEL,
        lane: AGENT_LANE_SUBAGENT,
        timeout: 0,
        inputProvenance: controllerInputProvenance(params.controller, params.entry.childSessionKey, params.cfg),
      },
      timeoutMs: 10_000,
    });
    if (typeof response?.runId === "string" && response.runId) {
      runId = response.runId;
    }
  } catch (err) {
    letQueueGo();
    clearSubagentRunSteerRestart(params.entry.runId);
    const error = err instanceof Error ? err.message : String(err);
    return {
      status: "error",
      runId,
      sessionKey: params.entry.childSessionKey,
      sessionId,
      error,
    };
  }

  replaceSubagentRunAfterSteer({
    previousRunId: params.entry.runId,
    nextRunId: runId,
    fallback: params.entry,
    runTimeoutSeconds: params.entry.runTimeoutSeconds ?? 0,
  });

  return {
    status: "accepted",
    runId,
    sessionKey: params.entry.childSessionKey,
    sessionId,
    mode: "restart",
    label: resolveSubagentLabel(params.entry),
    text: `steered ${resolveSubagentLabel(params.entry)}.`,
  };
}

/**
 * `action: "release"`: a session above the target releases it from the
 * restart-loop pause (A-1125-32, `gateway/restart-release.ts`). The same
 * position as kill and steer: the controller must be above the target by the
 * stored lineage, so the lead chain and the root chat (Mai) can, and no sibling,
 * stranger or session for itself. The runtime then checks the target is paused.
 */
export async function releaseControlledSubagentRestart(params: {
  cfg: PlayerOneConfig;
  controller: ResolvedSubagentController;
  entry: SubagentRunRecord;
  reason: string;
}): Promise<
  | { status: "released"; sessionKey: string; label: string; text: string }
  | {
      status: "forbidden" | "not_paused" | "operator_only" | "halted" | "invalid" | "error";
      sessionKey: string;
      error: string;
    }
> {
  const sessionKey = params.entry.childSessionKey;
  const ownershipError = ensureControllerOwnsRun({ controller: params.controller, entry: params.entry });
  if (ownershipError) {
    return { status: "forbidden", sessionKey, error: ownershipError };
  }
  if (params.controller.controlScope !== "children") {
    return { status: "forbidden", sessionKey, error: "Leaf subagents cannot control other sessions." };
  }
  if (params.controller.callerSessionKey === sessionKey) {
    return { status: "forbidden", sessionKey, error: "A session cannot release itself." };
  }
  const result = await releaseRestartPause({
    controllerSessionKey: params.controller.callerSessionKey,
    targetSessionKey: sessionKey,
    reason: params.reason,
  });
  return { ...result, sessionKey };
}

export async function sendControlledSubagentMessage(params: {
  cfg: PlayerOneConfig;
  controller: ResolvedSubagentController;
  entry: SubagentRunRecord;
  message: string;
}) {
  const ownershipError = ensureControllerOwnsRun({
    controller: params.controller,
    entry: params.entry,
  });
  if (ownershipError) {
    return { status: "forbidden" as const, error: ownershipError };
  }
  if (params.controller.controlScope !== "children") {
    return {
      status: "forbidden" as const,
      error: "Leaf subagents cannot control other sessions.",
    };
  }

  const targetSessionKey = params.entry.childSessionKey;
  const parsed = parseAgentSessionKey(targetSessionKey);
  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: parsed?.agentId,
  });
  const targetSessionEntry = SessionStore.get(storePath, targetSessionKey);
  const targetSessionId =
    typeof targetSessionEntry?.sessionId === "string" && targetSessionEntry.sessionId.trim()
      ? targetSessionEntry.sessionId.trim()
      : undefined;

  const idempotencyKey = crypto.randomUUID();
  let runId: string = idempotencyKey;
  const response = await subagentControlDeps.callGateway<{ runId: string }>({
    method: "agent",
    params: {
      message: params.message,
      sessionKey: targetSessionKey,
      sessionId: targetSessionId,
      idempotencyKey,
      deliver: false,
      channel: INTERNAL_MESSAGE_CHANNEL,
      lane: AGENT_LANE_SUBAGENT,
      timeout: 0,
      inputProvenance: controllerInputProvenance(params.controller, targetSessionKey, params.cfg),
    },
    timeoutMs: 10_000,
  });
  const responseRunId = typeof response?.runId === "string" ? response.runId : undefined;
  if (responseRunId) {
    runId = responseRunId;
  }

  const waitMs = 30_000;
  const wait = await subagentControlDeps.callGateway<{
    status?: string;
    error?: string;
    queued?: QueuedRunState;
  }>({
    method: "agent.wait",
    params: { runId, timeoutMs: waitMs },
    timeoutMs: waitMs + 2_000,
  });
  if (wait?.status === "timeout") {
    // Still waiting for a slot rather than still working: say which.
    return { status: "timeout" as const, runId, ...(wait.queued ? { queued: wait.queued } : {}) };
  }
  if (wait?.status === "error") {
    const answered = typeof wait.error === "string" ? wait.error : undefined;
    const readerSessionKey = params.controller.callerSessionKey;
    const waitError = runFailureForChat({ runId, answered, readerSessionKey }) ?? "unknown error";
    return { status: "error" as const, runId, error: waitError };
  }

  const history = await subagentControlDeps.callGateway<{
    messages: Array<unknown>;
  }>({
    method: "chat.history",
    params: { sessionKey: targetSessionKey, limit: 50 },
  });
  const filtered = stripToolMessages(Array.isArray(history?.messages) ? history.messages : []);
  const last = filtered.length > 0 ? filtered[filtered.length - 1] : undefined;
  const replyText = last ? extractAssistantText(last) : undefined;
  return { status: "ok" as const, runId, replyText };
}

export function resolveControlledSubagentTarget(
  runs: SubagentRunRecord[],
  token: string | undefined,
  options?: {
    recentMinutes?: number;
    isActive?: (entry: SubagentRunRecord) => boolean;
  },
): SubagentTargetResolution {
  return resolveSubagentTargetFromRuns({
    runs,
    token,
    recentWindowMinutes: options?.recentMinutes ?? DEFAULT_RECENT_MINUTES,
    label: (entry) => resolveSubagentLabel(entry),
    isActive: options?.isActive,
    errors: {
      missingTarget: "Missing subagent target.",
      invalidIndex: (value) => `Invalid subagent index: ${value}`,
      unknownSession: (value) => `Unknown subagent session: ${value}`,
      ambiguousLabel: (value) => `Ambiguous subagent label: ${value}`,
      ambiguousLabelPrefix: (value) => `Ambiguous subagent label prefix: ${value}`,
      ambiguousRunIdPrefix: (value) => `Ambiguous subagent run id prefix: ${value}`,
      unknownTarget: (value) => `Unknown subagent target: ${value}`,
    },
  });
}

export const __testing = {
  setDepsForTest(overrides?: Partial<SubagentControlDeps>) {
    subagentControlDeps = overrides
      ? {
          ...defaultSubagentControlDeps,
          ...overrides,
        }
      : defaultSubagentControlDeps;
  },
};
