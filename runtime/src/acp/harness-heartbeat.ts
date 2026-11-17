import type { SessionAcpMeta } from "../config/sessions/types.js";

/**
 * The heartbeat's decision for one coding harness session
 * (`gateway/harness-heartbeat.ts` reads the world and acts on it). Frank
 * (2026-11-17): "all that is needed is heartbeats every 15 mins to make sure no
 * harness has died and not resumed". A pure function of what was read, so every
 * row of the table is a plain test.
 *
 * It acts only where nothing else does. Boot recovery resumes a turn a restart
 * cut, and the manager's end notice tells of a run that died
 * (`agents/session-end-notice.ts`); both are first, and this is the second chance
 * for what they lost or never saw. In order:
 *
 * 1. A turn this process holds, running or waiting to start, is left alone
 *    whatever the row says: a quiet harness with a live turn is working. It is
 *    never cut, never resumed, and never read as an orphan.
 * 2. Input already queued for the session will start a turn of its own.
 * 3. A session waiting for an account to reset (`acp/harness-wait.ts`) is left
 *    until the reset, and sent on after it, every time: there is no cap, since
 *    each wait ends in a reset and each reset is its own event.
 * 4. An `error` the manager's end notice never settled in this process is told
 *    once: its notice was lost, or could not be written and was left to be told
 *    later. One it settled, told or skipped for a reason of its own (the
 *    operator's own turn, a halted manager), is left as it decided. An error from
 *    before this process started is a past process's to have settled, and
 *    telling it again at every restart would be noise.
 * 5. `running` with no live turn is an orphan: its process went with a crash, a
 *    kill or a restart nothing resumed after. It is resumed once, when nothing
 *    has shown it alive for a while. Its own journal, its last report to its
 *    manager and its last request through the endpoint all count as signs.
 *    Two orphans are not resumed, and are given up instead: the row is made to
 *    say the session is not running, so no later beat, and no later process,
 *    finds it cut off again. One whose end the end notice settled in this
 *    process (boot recovery gave it up, or its manager was told its run failed)
 *    is given up without another word. One cut off longer ago than boot
 *    recovery's own limit is given up and told to its manager once, in a line
 *    that wakes nobody: after a day the work has moved on, and the first beat
 *    on an installation must not set every old row working at once.
 * 6. `idle` is silence between turns, which is normal.
 *
 * The beat resumes at most `HARNESS_ORPHANS_PER_BEAT` orphans, the most
 * recently cut off first, and gives up as many old ones; the rest wait for the
 * next beat. A reset is not capped: accounts that reset together send their
 * sessions on together.
 *
 * A resume is queued, so the session may have moved on by the time its turn
 * takes the session: its manager wrote to it, or boot recovery resumed it.
 * The entry carries what it was for (`HarnessResumeOf`), and
 * `harnessResumeStillDue` asks the same question again then.
 */

export const HARNESS_HEARTBEAT_INTERVAL_MS = 15 * 60_000;

/**
 * A `running` session with nothing live and no sign of life for this long is an
 * orphan. Shorter than the beat, so an orphan is found within two beats, and
 * long enough that a turn about to begin, or a harness between two journal
 * notes, is not mistaken for one.
 */
export const HARNESS_QUIET_MS = 10 * 60_000;

/** How many orphans one beat resumes, and how many old ones it gives up; a reset's continue turn is not counted. */
export const HARNESS_ORPHANS_PER_BEAT = 5;

export type HarnessBeatFacts = {
  now: number;
  /** The row's own `acp.state`. */
  state: "idle" | "running" | "error";
  /** When the state was written (`acp.lastActivityAt`): the turn's start while `running`. */
  stateSince: number;
  /** The session's `acp.waiting` record, when it has one. */
  waiting?: { until: number; since: number };
  /** This process holds a turn for it, running or queued to start. */
  liveTurn: boolean;
  /** Input is in the session's queue, waiting or claimed: a turn of its own is on its way. */
  queuedInput: boolean;
  /** The manager's end notice decided about this session's end, in this process, since its state was written. */
  endSettled: boolean;
  /** The newest of its last journal entry, last report to its manager and last endpoint request. */
  signalAt?: number;
  /** When this gateway process started. */
  processStartedAt: number;
  /** An orphan cut off longer ago than this is not resumed: boot recovery's own limit (`gateway/active-runs.ts`). */
  resumeMaxAgeMs: number;
};

export type HarnessBeatLeft =
  | "live-turn"
  | "queued"
  | "waiting"
  | "alive"
  | "idle"
  | "error-before-start"
  | "end-settled";

export type HarnessBeat =
  | { action: "leave"; why: HarnessBeatLeft }
  /** `running` with nothing live: resume once. `since` is when the cut-off turn began, which names the orphaning. */
  | { action: "resume-orphan"; since: number }
  /** The reset it waited for has come: send the continue turn. */
  | { action: "resume-reset"; until: number; since: number }
  /** In `error` and not yet told: tell its manager once. `since` is when it failed. */
  | { action: "tell-error"; since: number }
  /** An orphan too old to resume: give it up and tell its manager once, waking nobody. */
  | { action: "tell-expired"; since: number }
  /** An orphan whose end is already settled: give it up, and tell nobody again. */
  | { action: "give-up"; since: number };

export function decideHarnessBeat(facts: HarnessBeatFacts): HarnessBeat {
  if (facts.liveTurn) {
    return { action: "leave", why: "live-turn" };
  }
  if (facts.queuedInput) {
    return { action: "leave", why: "queued" };
  }
  if (facts.waiting) {
    return facts.waiting.until > facts.now
      ? { action: "leave", why: "waiting" }
      : { action: "resume-reset", until: facts.waiting.until, since: facts.waiting.since };
  }
  if (facts.state === "error") {
    if (facts.stateSince < facts.processStartedAt) {
      return { action: "leave", why: "error-before-start" };
    }
    return facts.endSettled
      ? { action: "leave", why: "end-settled" }
      : { action: "tell-error", since: facts.stateSince };
  }
  if (facts.state === "running") {
    const quietFor = facts.now - Math.max(facts.stateSince, facts.signalAt ?? 0);
    if (quietFor < HARNESS_QUIET_MS) {
      return { action: "leave", why: "alive" };
    }
    if (facts.endSettled) {
      return { action: "give-up", since: facts.stateSince };
    }
    return quietFor > facts.resumeMaxAgeMs
      ? { action: "tell-expired", since: facts.stateSince }
      : { action: "resume-orphan", since: facts.stateSince };
  }
  return { action: "leave", why: "idle" };
}

/**
 * What a resume was for, carried in its entry's `data.resumeOf`: the orphaned
 * turn by when it began (the row's `lastActivityAt`), or the wait by its own
 * two times.
 */
export type HarnessResumeOf = { kind: "orphan"; since: number } | { kind: "reset"; until: number; since: number };

/** The entry's `data.resumeOf`, or undefined when the entry is no heartbeat's resume. */
export function harnessResumeOf(data: Record<string, unknown> | undefined): HarnessResumeOf | undefined {
  const of = data?.resumeOf as Partial<Record<"kind" | "since" | "until", unknown>> | undefined;
  if (!of || typeof of.since !== "number") {
    return undefined;
  }
  if (of.kind === "orphan") {
    return { kind: "orphan", since: of.since };
  }
  return of.kind === "reset" && typeof of.until === "number"
    ? { kind: "reset", until: of.until, since: of.since }
    : undefined;
}

/**
 * Is the session still cut off as the heartbeat found it? Asked when the
 * resume's turn has the session, and before the row is given up. An orphan is
 * while its row still says `running`: asked with no turn live, that is a turn
 * nothing holds, and any turn that ran in between left `idle` or `error`. (Not
 * by `lastActivityAt`, which a status read or an options write moves without
 * any turn.) A wait is while the row still holds the same record, which a
 * turn starting drops.
 */
export function harnessResumeStillDue(
  of: HarnessResumeOf,
  meta: Pick<SessionAcpMeta, "state" | "waiting"> | undefined,
): boolean {
  if (!meta) {
    return false;
  }
  if (of.kind === "orphan") {
    return meta.state === "running";
  }
  return meta.waiting?.until === of.until && meta.waiting.since === of.since;
}
