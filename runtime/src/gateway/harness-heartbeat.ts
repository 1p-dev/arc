import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { decideHarnessBeat, HARNESS_HEARTBEAT_INTERVAL_MS, type HarnessBeat } from "../acp/harness-heartbeat.js";
import { harnessWaitOf } from "../acp/harness-wait.js";
import { isAcpDispatchEnabledByPolicy } from "../acp/policy.js";
import { listAcpSessionEntries } from "../acp/runtime/session-meta.js";
import type { SessionEndFacts } from "../agents/session-end-notice.js";
import { countWaitingSessionInputsForSession } from "../agents/session-input/store.js";
import { endSettledSince } from "../agents/session-told.js";
import { loadConfig } from "../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import { lastJournalEntryAt } from "../journal/last-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { listLiveSeatKeys } from "../seat-keys/store.js";
import { isChatGenerationTrashed } from "../trash/store.js";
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
 * which comes first; this is the second chance.
 *
 * Each resume is told to the session's manager in the end notice's own path and
 * words (`gateway/session-end-notices.ts`), as a line that wakes nobody.
 */

export const HARNESS_HEARTBEAT_JOB = "harness-heartbeat";

export const HARNESS_HEARTBEAT_EVENTS = {
  resumed: "harness-resumed",
  errorTold: "harness-error-told",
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
  /** Input queued for the session that no turn has taken. */
  hasQueuedInput: (sessionKey: string, now: number) => boolean;
  /** The newest of its journal, its last report to its manager and its last request through the endpoint. */
  signalAt: (session: HarnessBeatSession) => number | undefined;
  /** The manager's end notice already decided about the failure that began at `since`. */
  errorSettled: (sessionKey: string, since: number) => boolean;
  /** Deliver the resume to the session's queue; what the queue says of it. */
  resume: (sessionKey: string, resume: ResumeInput) => Promise<"queued" | "duplicate" | "processed" | "dropped">;
  /** Tell the session's manager, in the end notice's path; never throws, and is not waited for. */
  tell: (facts: SessionEndFacts) => Promise<void>;
};

export type HarnessHeartbeatSummary = {
  checked: number;
  resumed: number;
  errorsTold: number;
  failed: number;
};

/** One beat over every session worth a look. A failure on one session never stops the others. */
export async function runHarnessHeartbeat(deps: HarnessHeartbeatDeps): Promise<HarnessHeartbeatSummary> {
  const summary: HarnessHeartbeatSummary = { checked: 0, resumed: 0, errorsTold: 0, failed: 0 };
  for (const session of await deps.list()) {
    summary.checked += 1;
    try {
      const done = await beatOne(deps, session);
      summary.resumed += done === "resumed" ? 1 : 0;
      summary.errorsTold += done === "error-told" ? 1 : 0;
    } catch (error) {
      summary.failed += 1;
      log().warn(
        { evt: HARNESS_HEARTBEAT_EVENTS.failed, session: session.sessionKey, error: String(error) },
        "could not check a coding harness session",
      );
    }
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
): Promise<"resumed" | "error-told" | null> {
  const { sessionKey, row, acp } = session;
  const now = deps.now();
  const waiting = harnessWaitOf(sessionKey, acp);
  const signalAt = deps.signalAt(session);
  const beat = decideHarnessBeat({
    now,
    state: acp.state,
    stateSince: acp.lastActivityAt,
    liveTurn: deps.hasLiveTurn(sessionKey),
    queuedInput: deps.hasQueuedInput(sessionKey, now),
    errorSettled: acp.state === "error" && deps.errorSettled(sessionKey, acp.lastActivityAt),
    processStartedAt: deps.processStartedAt,
    ...(waiting ? { waiting } : {}),
    ...(signalAt !== undefined ? { signalAt } : {}),
  });
  return await act(deps, session, beat, row);
}

async function act(
  deps: HarnessHeartbeatDeps,
  session: HarnessBeatSession,
  beat: HarnessBeat,
  row: SessionEntry,
): Promise<"resumed" | "error-told" | null> {
  const { sessionKey } = session;
  switch (beat.action) {
    case "leave":
      return null;
    case "tell-error":
      void deps.tell({ sessionKey, outcome: "died", died: "run-failed", at: beat.since, row });
      log().info(
        { evt: HARNESS_HEARTBEAT_EVENTS.errorTold, session: sessionKey },
        "told a harness's manager of its failure",
      );
      return "error-told";
    case "resume-orphan":
    case "resume-reset": {
      const reset = beat.action === "resume-reset";
      const resume = buildHarnessResumeInput({
        kind: reset ? "reset" : "orphan",
        sessionKey,
        stamp: reset ? `${beat.until}:${beat.since}` : String(beat.since),
        at: beat.since,
      });
      const status = await deps.resume(sessionKey, resume);
      // The queue holds the receipt of this key across restarts: anything but
      // `queued` is the same cut-off found again, already sent on.
      if (status !== "queued") {
        return null;
      }
      log().info(
        { evt: HARNESS_HEARTBEAT_EVENTS.resumed, session: sessionKey, kind: reset ? "reset" : "orphan" },
        "sent a coding harness on again",
      );
      void deps.tell({
        sessionKey,
        outcome: "resumed",
        resumed: reset ? "reset" : "orphan",
        at: reset ? beat.until : beat.since,
        row,
      });
      return "resumed";
    }
  }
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

export function gatewayHeartbeatDeps(): HarnessHeartbeatDeps {
  return {
    now: Date.now,
    processStartedAt: Date.now() - process.uptime() * 1000,
    list: listHarnessSessions,
    hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
    hasQueuedInput: (sessionKey, now) =>
      countWaitingSessionInputsForSession(getPlayerOneDb(), sessionKey, { runStartedAt: now, now }) > 0,
    signalAt: ({ sessionKey, row }) =>
      newest(
        readOrUndefined(() => lastJournalEntryAt(sessionKey)),
        row.lastReportedAt,
        readOrUndefined(() => lastEndpointRequestAt(sessionKey)),
      ),
    errorSettled: endSettledSince,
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
      "Every 15 minutes, finds a coding harness that died without anyone knowing, or waited for an account limit to reset, sends it on again once and tells its manager. A turn that is running is never touched.",
    intervalMs: HARNESS_HEARTBEAT_INTERVAL_MS,
    run: () => runHarnessHeartbeat(deps ?? gatewayHeartbeatDeps()),
  };
}
