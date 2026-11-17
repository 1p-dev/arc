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
 * 6. `idle` is silence between turns, which is normal.
 */

export const HARNESS_HEARTBEAT_INTERVAL_MS = 15 * 60_000;

/**
 * A `running` session with nothing live and no sign of life for this long is an
 * orphan. Shorter than the beat, so an orphan is found within two beats, and
 * long enough that a turn about to begin, or a harness between two journal
 * notes, is not mistaken for one.
 */
export const HARNESS_QUIET_MS = 10 * 60_000;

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
  /** Input is queued for the session and no turn has taken it. */
  queuedInput: boolean;
  /** The manager's end notice already settled this session's failure in this process. */
  errorSettled: boolean;
  /** The newest of its last journal entry, last report to its manager and last endpoint request. */
  signalAt?: number;
  /** When this gateway process started. */
  processStartedAt: number;
};

export type HarnessBeatLeft =
  | "live-turn"
  | "queued"
  | "waiting"
  | "alive"
  | "idle"
  | "error-before-start"
  | "error-settled";

export type HarnessBeat =
  | { action: "leave"; why: HarnessBeatLeft }
  /** `running` with nothing live: resume once. `since` is when the cut-off turn began, which names the orphaning. */
  | { action: "resume-orphan"; since: number }
  /** The reset it waited for has come: send the continue turn. */
  | { action: "resume-reset"; until: number; since: number }
  /** In `error` and not yet told: tell its manager once. `since` is when it failed. */
  | { action: "tell-error"; since: number };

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
    return facts.errorSettled
      ? { action: "leave", why: "error-settled" }
      : { action: "tell-error", since: facts.stateSince };
  }
  if (facts.state === "running") {
    const lastSign = Math.max(facts.stateSince, facts.signalAt ?? 0);
    return facts.now - lastSign >= HARNESS_QUIET_MS
      ? { action: "resume-orphan", since: facts.stateSince }
      : { action: "leave", why: "alive" };
  }
  return { action: "leave", why: "idle" };
}
