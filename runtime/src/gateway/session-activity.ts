import { LONGEST_REQUESTED_COMPACTION_MS } from "../agents/compaction-deadlines.js";
import type { SessionTurnHold } from "../process/turn-budget.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { AutoContinuationPending } from "./auto-continuation.js";

export type SessionActivityState =
  | "running"
  | "queued"
  | "tool_continuation"
  | "waiting_for_user"
  | "waiting_for_reset"
  | "failed"
  | "stopped"
  | "idle";

export interface SessionActivityCooldownWait {
  /** ISO 8601 timestamp when the cooled account resets. */
  until: string;
  /** Accounts-page display name for the cooled account (never a raw profile id). */
  account?: string;
  /** Number of queued inputs waiting on the session. */
  queuedCount: number;
  outage?: true;
}

export type SessionActivitySource =
  | "active_run"
  | "queue"
  | "auto_continuation"
  | "user_prompt"
  | "session_status"
  | "idle";

export interface SessionActivityStuck {
  noticeAt: number;
  lastProgressAt: number;
  /** The turn has not made its first request yet: the chat's line says so and does not point at Stop. */
  starting?: true;
}

export interface SessionActivityPrompt {
  toolName: "user_prompt";
  toolCallId?: string;
  promptId?: string;
  status?: string;
}

export interface SessionActivity {
  sessionKey: string;
  state: SessionActivityState;
  active: boolean;
  /**
   * A compaction is running for this session RIGHT NOW.
   *
   * Carried alongside `state` rather than as a new state value, so every
   * existing consumer of the state machine is untouched. It exists because the
   * live `compaction` event stream only reaches clients that were CONNECTED
   * when the compaction began: a page opened mid-compaction saw nothing until
   * the end frame, which on a long thread is minutes of a chat that looks
   * frozen. This lets a fresh page adopt the in-flight state from history.
   */
  compacting: boolean;
  /**
   * The episode compacting the session, while `compacting` and it has one:
   * the id `chat.compaction.start` named and its `chat.compaction.end` will
   * name, and the `operationId` of its status entries. A page that opens or
   * reloads mid-compaction names its card by it.
   */
  compactionEpisodeId?: string;
  /**
   * The running turn has made no progress for the stuck threshold (#778):
   * `noticeAt` is when the heartbeat said so, `lastProgressAt` the last event
   * the run produced. Carried alongside `state`, like `compacting`, and only on
   * a running turn. The chat shows a "looks stuck" line, pointing at Stop unless
   * the turn is `starting`; the turn itself is left alone.
   */
  stuck?: SessionActivityStuck;
  /**
   * A queued background turn for this session is currently paused by a
   * turn-budget hold (e.g. `disk-critical`). Carried alongside `state: "queued"`
   * so existing state-machine consumers stay untouched.
   */
  hold?: SessionTurnHold;
  /**
   * Present when the session is parked waiting for a cooled account to reset
   * (`state: "waiting_for_reset"`, `active: false`).
   */
  cooldownWait?: SessionActivityCooldownWait;
  awaitingUser: boolean;
  source: SessionActivitySource;
  activeRunId?: string;
  queuedRunPending?: boolean;
  autoContinuationPending?: AutoContinuationPending;
  prompt?: SessionActivityPrompt;
  status?: string | null;
  updatedAt: number;
}

/**
 * Sessions with a compaction in flight, mapped to when it started.
 *
 * In-memory ON PURPOSE. A compaction cannot outlive the process running it, so
 * a restart clearing this is correct: the alternative -- inferring from a
 * durable "running" status entry with no terminal pair -- reports a compaction
 * that died with the process as though it were still going, forever.
 *
 * Reliability rests on two INDEPENDENT guarantees, because a stuck entry shows
 * a permanent "compacting" indicator on a session that is idle:
 *
 *   1. The caller clears in a `finally`, so every exit -- success, refusal,
 *      failure, abort, throw -- clears it.
 *   2. Entries expire. Even if (1) were ever bypassed, an entry older than the
 *      compaction safety timeout is treated as gone, because no compaction
 *      outlives that timeout by definition.
 *
 * (1) alone would be a promise about every future code path; (2) makes the
 * failure self-healing rather than permanent.
 *
 * The age outlives the longest requested compaction (the run that only
 * compacts, then the separate compactor), with room for the lanes it waits
 * on: an entry that expired under a running episode let a second request
 * start a rival one. A release names its episode and ends only that one, so a
 * request that outlived its entry cannot end the episode that came after it.
 */
export const COMPACTING_ENTRY_MAX_AGE_MS = LONGEST_REQUESTED_COMPACTION_MS + 10 * 60_000;
const COMPACTING_SESSIONS_KEY = Symbol.for("g1.gateway.compactingSessions");

/**
 * On `globalThis`, not module scope, for the same reason accept-pending is:
 * a bundler can give the runtime and the embedded runner SEPARATE copies of
 * this module, and the writer (compaction) and the reader (chat.history) live
 * on opposite sides of that seam. Two copies means the flag is written into
 * one map and read from another -- silently always false.
 */
type CompactingSessionEntry = {
  startedAt: number;
  /**
   * The episode this session is compacting under, when the caller named one.
   *
   * Carried here rather than in a second map: a second request has to be
   * ABSORBED into the episode already running (it returns that episode's id
   * instead of starting a rival compaction), and two maps that must agree on
   * which session is compacting is exactly the split this symbol exists to
   * prevent.
   */
  episodeId?: string;
};

function compactingSessions(): Map<string, CompactingSessionEntry> {
  return resolveGlobalSingleton(COMPACTING_SESSIONS_KEY, () => new Map<string, CompactingSessionEntry>());
}

/**
 * Drop expired entries. Growth is bounded by CONCURRENT compactions (a session
 * lock serialises them per session), so this map holds a handful of entries in
 * practice and every one is removed on the caller's finally. The sweep exists
 * for the theoretical case where a clear is skipped AND that key is never read
 * again: lazy expiry alone would never reclaim it, because lazy expiry only
 * runs on a read of that same key. Cheap because it runs on compaction START,
 * which is rare, over a map this small.
 */
function sweepExpired(now: number): void {
  const map = compactingSessions();
  for (const [key, entry] of map) {
    if (now - entry.startedAt > COMPACTING_ENTRY_MAX_AGE_MS) {
      map.delete(key);
    }
  }
}

export function markSessionCompacting(
  sessionKey: string | undefined,
  compacting: boolean,
  now = Date.now(),
  episodeId?: string,
): void {
  // Undefined is a real case: a compaction can run on a session the caller
  // never named. It cannot be routed to a client either, so silently doing
  // nothing is the honest behaviour, not a swallowed error.
  const key = sessionKey?.trim();
  if (!key) {
    return;
  }
  if (compacting) {
    sweepExpired(now);
    const existing = compactingSessions().get(key);
    // Re-marking an episode already in flight must not restart its clock or
    // forget its id: the executor marks again at `running` after the request
    // path marked at `requested`, and that is the same episode.
    const episode = episodeId?.trim() || existing?.episodeId;
    compactingSessions().set(key, {
      startedAt: existing && now - existing.startedAt <= COMPACTING_ENTRY_MAX_AGE_MS ? existing.startedAt : now,
      ...(episode ? { episodeId: episode } : {}),
    });
  } else {
    // A release that names its episode ends only that one: the session may be
    // compacting under a later episode by now.
    const releasing = episodeId?.trim();
    const holder = compactingSessions().get(key)?.episodeId;
    if (releasing && holder && holder !== releasing) {
      return;
    }
    compactingSessions().delete(key);
  }
}

/**
 * The episode currently compacting this session, or undefined.
 *
 * The one read a second request needs: it is absorbed into this episode rather
 * than starting a rival one, and the caller reports this id back.
 */
export function readCompactingEpisodeId(sessionKey: string, now = Date.now()): string | undefined {
  return isSessionCompacting(sessionKey, now) ? compactingSessions().get(sessionKey.trim())?.episodeId : undefined;
}

export function isSessionCompacting(sessionKey: string, now = Date.now()): boolean {
  const key = sessionKey.trim();
  const entry = compactingSessions().get(key);
  if (entry === undefined) {
    return false;
  }
  if (now - entry.startedAt > COMPACTING_ENTRY_MAX_AGE_MS) {
    compactingSessions().delete(key);
    return false;
  }
  return true;
}

export function resetCompactingSessionsForTest(): void {
  compactingSessions().clear();
}

/** Live entry count. Exposed so a test can prove growth is bounded. */
export function compactingSessionCountForTest(): number {
  return compactingSessions().size;
}

export interface ResolveSessionActivityParams {
  sessionKey: string;
  /** Overrides the in-flight registry. Tests pass it; production omits it. */
  compacting?: boolean;
  activeRunId?: string | null;
  queuedRunPending?: boolean;
  /**
   * Run id of a turn that has been ACCEPTED but whose run has not yet
   * registered (the accept->lifecycle:start spin-up window). Treated as active
   * "queued" work so the indicator stays up during spin-up instead of briefly
   * resolving to the previous turn's persisted status. See accept-pending.ts.
   */
  acceptPending?: string | null;
  autoContinuationPending?: AutoContinuationPending | null;
  status?: string | null;
  messages?: readonly unknown[];
  now?: number;
  /** The stuck-turn notice standing for this chat (`getStuckTurnNotice`), if any. */
  stuck?: SessionActivityStuck | null;
  /** Active turn-budget hold pausing this session's queued background turn, if any. */
  hold?: SessionTurnHold | null;
  /** Active account cooldown wait pausing this session until reset, if any. */
  cooldownWait?: SessionActivityCooldownWait | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const record = asRecord(block);
      return typeof record?.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function contentObject(content: unknown): Record<string, unknown> | null {
  const direct = asRecord(content);
  if (direct) {
    return direct;
  }
  const text = contentText(content);
  return text ? parseJsonObject(text) : null;
}

function promptFromWaitingToolResult(message: Record<string, unknown>): SessionActivityPrompt | null {
  if (message.role !== "toolResult") {
    return null;
  }
  const toolName = asString(message.toolName) ?? asString(message.name);
  if (toolName !== "user_prompt") {
    return null;
  }

  const details = asRecord(message.details);
  const result = asRecord(message.result) ?? contentObject(message.content);
  const status = asString(details?.status) ?? asString(result?.status);
  if (status !== "waiting") {
    return null;
  }

  const toolCallId =
    asString(message.toolCallId) ??
    asString(message.id) ??
    asString(details?.toolCallId) ??
    asString(result?.toolCallId);
  const promptId = asString(details?.promptId) ?? asString(result?.promptId);

  return {
    toolName: "user_prompt",
    ...(toolCallId ? { toolCallId } : {}),
    ...(promptId ? { promptId } : {}),
    status,
  };
}

export function deriveWaitingUserPrompt(messages: readonly unknown[] = []): SessionActivityPrompt | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = asRecord(messages[i]);
    if (!message) {
      continue;
    }

    if (message.role === "user") {
      return null;
    }

    const prompt = promptFromWaitingToolResult(message);
    if (prompt) {
      return prompt;
    }

    if (message.role === "toolResult") {
      return null;
    }
  }
  return null;
}

function baseActivity(
  params: ResolveSessionActivityParams,
): Pick<SessionActivity, "sessionKey" | "status" | "updatedAt"> {
  return {
    sessionKey: params.sessionKey,
    status: params.status ?? null,
    updatedAt: params.now ?? Date.now(),
  };
}

export function resolveSessionActivity(params: ResolveSessionActivityParams): SessionActivity {
  const compacting = params.compacting ?? isSessionCompacting(params.sessionKey);
  // The episode's id beside the flag, so a page that opens mid-compaction can
  // name the card the episode's end will close.
  const compactionEpisodeId = compacting ? readCompactingEpisodeId(params.sessionKey, params.now) : undefined;
  const compaction = { compacting, ...(compactionEpisodeId ? { compactionEpisodeId } : {}) };
  const activeRunId = asString(params.activeRunId);
  const queuedRunPending = params.queuedRunPending === true;
  const autoContinuationPending = params.autoContinuationPending ?? null;
  const base = baseActivity(params);

  if (activeRunId) {
    return {
      ...base,
      state: "running",
      active: true,
      ...compaction,
      ...(params.stuck ? { stuck: params.stuck } : {}),
      awaitingUser: false,
      source: "active_run",
      activeRunId,
      queuedRunPending,
    };
  }

  if (queuedRunPending || params.hold) {
    return {
      ...base,
      state: "queued",
      active: true,
      ...compaction,
      ...(params.hold ? { hold: params.hold } : {}),
      awaitingUser: false,
      source: "queue",
      queuedRunPending: true,
    };
  }

  // A turn was accepted but its run has not registered yet. Report it as active
  // "queued" work -- the same state a lane-queued run uses, which the UI already
  // treats as active -- so the run indicator stays up across the spin-up window
  // instead of dropping to the previous turn's persisted "stopped". Ordered
  // below a real active/queued run (those always win) and above the persisted
  // status checks. The runId is carried through so the UI can adopt it early and
  // recognise the matching lifecycle:start as the same run.
  const acceptPending = asString(params.acceptPending);
  if (acceptPending) {
    return {
      ...base,
      state: "queued",
      active: true,
      ...compaction,
      awaitingUser: false,
      source: "queue",
      queuedRunPending: true,
      activeRunId: acceptPending,
    };
  }

  if (autoContinuationPending) {
    return {
      ...base,
      state: "tool_continuation",
      active: true,
      ...compaction,
      awaitingUser: false,
      source: "auto_continuation",
      autoContinuationPending,
    };
  }

  const prompt = deriveWaitingUserPrompt(params.messages);
  if (prompt) {
    return {
      ...base,
      state: "waiting_for_user",
      active: false,
      ...compaction,
      awaitingUser: true,
      source: "user_prompt",
      prompt,
    };
  }

  if (params.cooldownWait) {
    return {
      ...base,
      state: "waiting_for_reset",
      active: false,
      cooldownWait: params.cooldownWait,
      ...compaction,
      awaitingUser: false,
      source: "session_status",
    };
  }

  const status = (params.status ?? "").trim().toLowerCase();
  if (status === "failed") {
    return {
      ...base,
      state: "failed",
      active: false,
      ...compaction,
      awaitingUser: false,
      source: "session_status",
    };
  }
  if (status === "done" || status === "killed" || status === "timeout" || status === "stopped") {
    return {
      ...base,
      state: "stopped",
      active: false,
      ...compaction,
      awaitingUser: false,
      source: "session_status",
    };
  }

  return {
    ...base,
    state: "idle",
    active: false,
    ...compaction,
    awaitingUser: false,
    source: "idle",
  };
}
