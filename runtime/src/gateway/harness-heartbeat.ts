import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import {
  decideHarnessBeat,
  HARNESS_HEARTBEAT_INTERVAL_MS,
  HARNESS_ORPHAN_RESUMES_PER_BEAT,
  type HarnessResumeOf,
} from "../acp/harness-heartbeat.js";
import { harnessWaitOf } from "../acp/harness-wait.js";
import { isAcpDispatchEnabledByPolicy } from "../acp/policy.js";
import { listAcpSessionEntries } from "../acp/runtime/session-meta.js";
import type { SessionEndFacts } from "../agents/session-end-notice.js";
import { hasQueuedSessionInput } from "../agents/session-input/store.js";
import { SessionInputTargetNotFoundError } from "../agents/session-input/types.js";
import { endSettledSince } from "../agents/session-told.js";
import { loadConfig } from "../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import { lastJournalEntryAt } from "../journal/last-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { listLiveSeatKeys } from "../seat-keys/store.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { RESUME_MAX_AGE_MS } from "./active-runs.js";
import { resolveLiveApiKeyById } from "./api-keys-store.js";
import { buildHarnessResumeInput } from "./harness-resume-input.js";
import type { MaintenanceJob } from "./maintenance-scheduler.js";
import { noticeGatewaySessionEnd } from "./session-end-notices.js";

/**
 * The coding harness heartbeat: a maintenance job, every 15 minutes, that finds
 * a harness that died without anyone knowing, or waited for an account limit to
 * reset, and sends it on again, once. The decision for each session is
 * `acp/harness-heartbeat.ts`; this reads the world for it and acts on the
 * answer. Frank (2026-11-17): "all that is needed is heartbeats every 15 mins
 * to make sure no harness has died and not resumed".
 *
 * It never cuts or resumes a turn that is running: a session with a live turn
 * is left as it is. It never resumes one orphaning twice: the resume's key
 * names the session and the moment its cut-off turn began, so the next beat,
 * or the next boot, finds the receipt in the session-input queue, which holds
 * across restarts. Every other resume is boot recovery's (`gateway/active-runs.ts`),
 * which comes first; this is the second chance. It keeps boot recovery's
 * limits: nothing cut off more than a day ago is resumed, nothing boot
 * recovery gave up in this process, and a few orphans a beat at most.
 *
 * Each resume is told to the session's manager in the end notice's own path and
 * words (`gateway/session-end-notices.ts`), as a line that wakes nobody. A
 * resume that was taken from the queue and started no turn (the chat was gone,
 * the gateway stopped under it) is told as a death once it is found so on two
 * beats, so a manager told "resumed" is not left believing it.
 */

export const HARNESS_HEARTBEAT_JOB = "harness-heartbeat";

export const HARNESS_HEARTBEAT_EVENTS = {
  resumed: "harness-resumed",
  errorTold: "harness-error-told",
  notResumed: "harness-not-resumed",
  deferred: "harness-resumes-deferred",
  failed: "harness-heartbeat-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/harness-heartbeat"), "harness-heartbeat");
  return taggedLog;
}

export type HarnessBeatSession = { sessionKey: string; row: SessionEntry; acp: SessionAcpMeta };

type ResumeInput = ReturnType<typeof buildHarnessResumeInput>;

export type HarnessHeartbeatDeps = {
  now: () => number;
  /** When this gateway process started. */
  processStartedAt: number;
  /** The sessions worth a look: persistent, not halted or trashed, and not idle with nothing to resume. */
  list: () => Promise<HarnessBeatSession[]>;
  hasLiveTurn: (sessionKey: string) => boolean;
  /** Input in the session's queue, waiting or claimed: either way a turn of its own is on its way. */
  hasQueuedInput: (sessionKey: string) => boolean;
  /** The newest of its journal, its last report to its manager and its last request through the endpoint. */
  signalAt: (session: HarnessBeatSession) => number | undefined;
  /** The manager's end notice decided about the session's end, in this process, at or after `since`. */
  endSettled: (sessionKey: string, since: number) => boolean;
  /** An orphan cut off longer ago than this is told and not resumed. */
  resumeMaxAgeMs: number;
  /**
   * The resume each session was last found consumed with no turn to show for
   * it, by its key. One sighting may be a turn about to take the session; the
   * same key on the next beat is a resume that never started.
   */
  consumedBefore: Map<string, string>;
  /** Deliver the resume to the session's queue; what the queue says of it. */
  resume: (sessionKey: string, resume: ResumeInput) => Promise<"queued" | "duplicate" | "processed" | "dropped">;
  /** Tell the session's manager, in the end notice's path; never throws. A resume's line is not waited for. */
  tell: (facts: SessionEndFacts) => Promise<void>;
};

export type HarnessHeartbeatSummary = {
  checked: number;
  resumed: number;
  /** Managers told of a death: an error nobody told, or a session that was not resumed. */
  diedTold: number;
  /** Orphans past this beat's cap, left for the next. */
  deferred: number;
  failed: number;
};

type BeatDone = "resumed-orphan" | "resumed-reset" | "died-told" | "deferred" | null;

/** One beat over every session worth a look. A failure on one session never stops the others. */
export async function runHarnessHeartbeat(deps: HarnessHeartbeatDeps): Promise<HarnessHeartbeatSummary> {
  const summary: HarnessHeartbeatSummary = { checked: 0, resumed: 0, diedTold: 0, deferred: 0, failed: 0 };
  // The most recently cut off first: under the cap, those are the ones whose work is still wanted.
  const sessions = (await deps.list()).toSorted((a, b) => b.acp.lastActivityAt - a.acp.lastActivityAt);
  let orphansLeft = HARNESS_ORPHAN_RESUMES_PER_BEAT;
  for (const session of sessions) {
    summary.checked += 1;
    try {
      const done = await beatOne(deps, session, orphansLeft > 0);
      orphansLeft -= done === "resumed-orphan" ? 1 : 0;
      summary.resumed += done === "resumed-orphan" || done === "resumed-reset" ? 1 : 0;
      summary.diedTold += done === "died-told" ? 1 : 0;
      summary.deferred += done === "deferred" ? 1 : 0;
    } catch (error) {
      summary.failed += 1;
      log().warn(
        { evt: HARNESS_HEARTBEAT_EVENTS.failed, session: session.sessionKey, error: String(error) },
        "could not check a coding harness session",
      );
    }
  }
  const listed = new Set(sessions.map((session) => session.sessionKey));
  for (const sessionKey of deps.consumedBefore.keys()) {
    if (!listed.has(sessionKey)) {
      deps.consumedBefore.delete(sessionKey);
    }
  }
  if (summary.deferred > 0) {
    log().info(
      { evt: HARNESS_HEARTBEAT_EVENTS.deferred, deferred: summary.deferred, resumed: summary.resumed },
      "left orphaned coding harnesses for the next beat",
    );
  }
  if (summary.failed > 0) {
    // Thrown on, so Background Tasks counts the run as failed.
    throw new Error(`could not check ${summary.failed} of ${summary.checked} coding harness sessions`);
  }
  return summary;
}

async function beatOne(
  deps: HarnessHeartbeatDeps,
  session: HarnessBeatSession,
  mayResumeOrphan: boolean,
): Promise<BeatDone> {
  const { sessionKey, acp } = session;
  const now = deps.now();
  const waiting = harnessWaitOf(sessionKey, acp);
  const signalAt = deps.signalAt(session);
  const beat = decideHarnessBeat({
    now,
    state: acp.state,
    stateSince: acp.lastActivityAt,
    liveTurn: deps.hasLiveTurn(sessionKey),
    queuedInput: deps.hasQueuedInput(sessionKey),
    endSettled: acp.state !== "idle" && deps.endSettled(sessionKey, acp.lastActivityAt),
    processStartedAt: deps.processStartedAt,
    resumeMaxAgeMs: deps.resumeMaxAgeMs,
    ...(waiting ? { waiting } : {}),
    ...(signalAt !== undefined ? { signalAt } : {}),
  });
  if (beat.action !== "resume-orphan" && beat.action !== "resume-reset") {
    deps.consumedBefore.delete(sessionKey);
  }
  switch (beat.action) {
    case "leave":
      return null;
    case "tell-error":
      void deps.tell({ sessionKey, outcome: "died", died: "run-failed", at: beat.since, row: session.row });
      log().info(
        { evt: HARNESS_HEARTBEAT_EVENTS.errorTold, session: sessionKey },
        "told a harness's manager of its failure",
      );
      return "died-told";
    case "tell-expired":
      return await tellNotResumed(deps, session, { died: "too-old", at: beat.since, why: "too-old" });
    case "resume-orphan":
      return mayResumeOrphan ? await resume(deps, session, { kind: "orphan", since: beat.since }) : "deferred";
    case "resume-reset":
      return await resume(deps, session, { kind: "reset", until: beat.until, since: beat.since });
  }
}

/**
 * The session was cut off and is not sent on: its manager hears it died, once
 * (the notice keys on `at`, and settles the end, so the next beat leaves it).
 * Waited for, unlike a resume's line: the first beat on an installation may
 * find many old rows, and their lines are written one at a time.
 */
async function tellNotResumed(
  deps: HarnessHeartbeatDeps,
  session: HarnessBeatSession,
  params: { died: "too-old" | "not-resumed"; at: number; why: "too-old" | "chat-gone" | "never-started" },
): Promise<BeatDone> {
  const { sessionKey, row } = session;
  await deps.tell({ sessionKey, outcome: "died", died: params.died, at: params.at, row });
  log().info(
    { evt: HARNESS_HEARTBEAT_EVENTS.notResumed, session: sessionKey, why: params.why },
    "did not resume a coding harness that was cut off, and told its manager",
  );
  return "died-told";
}

async function resume(deps: HarnessHeartbeatDeps, session: HarnessBeatSession, of: HarnessResumeOf): Promise<BeatDone> {
  const { sessionKey, row } = session;
  const input = buildHarnessResumeInput({ sessionKey, of });
  // When it was cut off, for its line: the orphaned turn's start, or the reset a wait ended at.
  const at = of.kind === "reset" ? of.until : of.since;
  let status: Awaited<ReturnType<HarnessHeartbeatDeps["resume"]>>;
  try {
    status = await deps.resume(sessionKey, input);
  } catch (error) {
    if (error instanceof SessionInputTargetNotFoundError) {
      // Its chat or its agent is gone: nothing to send on, now or on the next beat.
      return await tellNotResumed(deps, session, { died: "not-resumed", at, why: "chat-gone" });
    }
    throw error;
  }
  if (status === "queued") {
    deps.consumedBefore.delete(sessionKey);
    log().info(
      { evt: HARNESS_HEARTBEAT_EVENTS.resumed, session: sessionKey, kind: of.kind },
      "sent a coding harness on again",
    );
    void deps.tell({ sessionKey, outcome: "resumed", resumed: of.kind, at, row });
    return of.kind === "reset" ? "resumed-reset" : "resumed-orphan";
  }
  // The queue holds the receipt of this key across restarts: anything but
  // `queued` is the same cut-off found again, already sent on. `duplicate` is
  // still in the queue and will run.
  if (status === "duplicate") {
    return null;
  }
  // Taken from the queue, or dropped by it, and the session is still cut off.
  // Once may be a turn about to take the session; twice is one that never did.
  if (deps.consumedBefore.get(sessionKey) !== input.idempotencyKey) {
    deps.consumedBefore.set(sessionKey, input.idempotencyKey);
    return null;
  }
  return await tellNotResumed(deps, session, { died: "not-resumed", at, why: "never-started" });
}

function newest(...times: Array<number | null | undefined>): number | undefined {
  const known = times.filter((time): time is number => typeof time === "number" && Number.isFinite(time));
  return known.length > 0 ? Math.max(...known) : undefined;
}

/** A probe that cannot read is no sign of life, and never stops the beat. */
function readOrUndefined<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** The last request through the endpoint, by the session's own seat key; undefined when it has none. */
function lastEndpointRequestAt(sessionKey: string): number | undefined {
  return newest(...listLiveSeatKeys({ sessionKey }).map((seat) => resolveLiveApiKeyById(seat.keyId)?.lastUsedAt));
}

async function listHarnessSessions(): Promise<HarnessBeatSession[]> {
  const cfg = loadConfig();
  if (!isAcpDispatchEnabledByPolicy(cfg)) {
    return [];
  }
  const entries = await listAcpSessionEntries({ cfg });
  return entries.flatMap(({ sessionKey, entry, acp }) => {
    if (!entry || !acp || acp.mode !== "persistent") {
      return [];
    }
    // A halted harness takes no notice, and a manager's halt is its own to lift.
    if (typeof entry.haltedAt === "number") {
      return [];
    }
    // Idle with nothing to resume is silence between turns.
    if (acp.state === "idle" && !acp.waiting) {
      return [];
    }
    if (readOrUndefined(() => isChatGenerationTrashed(sessionKey, entry.sessionId))) {
      return [];
    }
    return [{ sessionKey, row: entry, acp }];
  });
}

/** This process's memory of resumes found consumed; a restart empties it, and the next two beats fill it again. */
const consumedBefore = new Map<string, string>();

export function gatewayHeartbeatDeps(): HarnessHeartbeatDeps {
  return {
    now: Date.now,
    processStartedAt: Date.now() - process.uptime() * 1000,
    list: listHarnessSessions,
    hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
    hasQueuedInput: (sessionKey) => hasQueuedSessionInput(getPlayerOneDb(), sessionKey),
    signalAt: ({ sessionKey, row }) =>
      newest(
        readOrUndefined(() => lastJournalEntryAt(sessionKey)),
        row.lastReportedAt,
        readOrUndefined(() => lastEndpointRequestAt(sessionKey)),
      ),
    endSettled: endSettledSince,
    resumeMaxAgeMs: RESUME_MAX_AGE_MS,
    consumedBefore,
    resume: async (sessionKey, resume) => {
      // Loaded on first use: the queue's delivery brings the whole plugin runtime.
      const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
      const result = await deliverSystemSessionInput({
        sessionKey,
        idempotencyKey: resume.idempotencyKey,
        input: resume.input,
        consumeOnClaim: resume.consumeOnClaim,
      });
      return result.status;
    },
    tell: noticeGatewaySessionEnd,
  };
}

/** The job, for the gateway's maintenance scheduler (`gateway/server-maintenance.ts`). */
export function harnessHeartbeatJob(deps?: HarnessHeartbeatDeps): MaintenanceJob {
  return {
    name: HARNESS_HEARTBEAT_JOB,
    label: "Coding harness check",
    description:
      "Every 15 minutes, finds a coding harness that died without anyone knowing, or waited for an account limit to reset, sends it on again once and tells its manager. A turn that is running is never touched, and one cut off more than a day ago is told, not resumed.",
    intervalMs: HARNESS_HEARTBEAT_INTERVAL_MS,
    run: () => runHarnessHeartbeat(deps ?? gatewayHeartbeatDeps()),
  };
}
