import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";

/**
 * How much of a Sidekick computer's output crosses the wire, how much of it
 * the model reads, and how long the rest stays pageable.
 *
 * Three different numbers, and conflating them was the bug this file exists to
 * prevent. Before this, one `maxOutput` was sent to the companion as its own
 * cap, so asking for a smaller result made the computer throw the rest away and
 * `process log` had nothing left to page: the output was gone at the source,
 * not merely unshown. Ruling 5 of `private-repo/1p/plans/sidekick/sections/05-full-access.md` wants the
 * opposite -- complete output, bounded, with a marker naming what was cut and
 * how to read the rest -- so the three are separated here:
 *
 * - the **wire clamp** is what the companion is told to cap a run at. It is the
 *   hard clamp unless the model explicitly asked for less, so the gateway holds
 *   the whole run and can answer for it.
 * - the **shown budget** is how much of it goes into the tool result. Small by
 *   default, because a result is prompt text the model pays for on every later
 *   turn of the session, and most of a large output is never read.
 * - the **retention budget** is how much stays in the process registry for
 *   `process log` to page, and for how long.
 *
 * Retention is memory this gateway holds for as long as the TTL, on an instance
 * where unbounded in-memory payloads have evicted the pod before
 * (`engram/concepts/decisions/exec-memory-governance.md`,
 * `engram/events/2026/08/11.md`). So every one of these has a ceiling, none is
 * unbounded, and the ceilings are configuration rather than constants.
 */

/**
 * The most a single node run may send, whatever anyone configures.
 *
 * The companion streams into memory before it answers and the payload crosses
 * one socket frame, so this is a wire and memory bound, not a preference.
 */
export const NODE_OUTPUT_HARD_CLAMP_BYTES = 5_000_000;

/** Combined stdout+stderr characters shown in the tool result by default. */
export const DEFAULT_NODE_SHOWN_CHARS = 20_000;

/** How long a finished node run's output stays pageable, by default. */
export const DEFAULT_NODE_RETAIN_MS = 30 * 60 * 1000;

/** Characters of a node run's output kept for paging, by default. */
export const DEFAULT_NODE_RETAIN_CHARS = NODE_OUTPUT_HARD_CLAMP_BYTES;

/** `tools.exec.nodeOutput`, as the exec tool receives it. */
export type NodeOutputConfig = {
  defaultOutputChars?: number;
  retainOutputMs?: number;
  retainOutputBytesPerSession?: number;
};

export type NodeOutputLimits = {
  /** Characters of combined stdout+stderr the result shows when the call asks for no more. */
  shownChars: number;
  /** Characters retained in the process registry for `process log`. */
  retainChars: number;
  /** How long the finished run stays pageable. */
  retainMs: number;
};

/**
 * Resolve the three limits from config, then environment, then the defaults.
 *
 * Environment is read on each call rather than at module load so a test can set
 * it and a running gateway picks up a restart's value without a rebuild; the
 * cost is a `process.env` lookup per exec call, which is nothing next to a
 * round trip to somebody's laptop.
 */
export function resolveNodeOutputLimits(config?: NodeOutputConfig): NodeOutputLimits {
  return {
    shownChars: clampWithDefault(
      config?.defaultOutputChars ?? readEnvInt("PLAYER_ONE_NODE_OUTPUT_CHARS"),
      DEFAULT_NODE_SHOWN_CHARS,
      500,
      NODE_OUTPUT_HARD_CLAMP_BYTES,
    ),
    retainChars: clampWithDefault(
      config?.retainOutputBytesPerSession ?? readEnvInt("PLAYER_ONE_NODE_RETAIN_CHARS"),
      DEFAULT_NODE_RETAIN_CHARS,
      1_000,
      NODE_OUTPUT_HARD_CLAMP_BYTES,
    ),
    retainMs: clampWithDefault(
      config?.retainOutputMs ?? readEnvInt("PLAYER_ONE_NODE_RETAIN_MS"),
      DEFAULT_NODE_RETAIN_MS,
      60_000,
      3 * 60 * 60 * 1000,
    ),
  };
}

/**
 * What to tell the companion to cap this run at.
 *
 * The hard clamp unless the model asked for less: a call that asks to see
 * 2,000 characters has no use for five megabytes on the wire, and one that
 * asks for nothing in particular wants the run held whole so it can page it.
 */
export function resolveNodeWireClampBytes(requestedChars: number | undefined): number {
  if (typeof requestedChars !== "number" || !Number.isFinite(requestedChars)) {
    return NODE_OUTPUT_HARD_CLAMP_BYTES;
  }
  return Math.max(1_000, Math.min(NODE_OUTPUT_HARD_CLAMP_BYTES, Math.floor(requestedChars)));
}

export type ShownBudget = { stdout: number; stderr: number };

/**
 * Divide the shown budget between the two streams.
 *
 * Ruling 4 is that both streams are returned and neither stands in for the
 * other, so a chatty stdout must not be able to push the one line of stderr
 * that explains the failure out of the result. stderr is therefore guaranteed
 * up to half the budget; anything it does not use goes to stdout, and anything
 * stdout does not use goes back to stderr, so a budget is never left unspent.
 */
export function splitShownBudget(stdoutChars: number, stderrChars: number, budget: number): ShownBudget {
  const total = Math.max(0, Math.floor(budget));
  if (stdoutChars + stderrChars <= total) {
    return { stdout: stdoutChars, stderr: stderrChars };
  }
  const stderrGuarantee = Math.min(stderrChars, Math.floor(total / 2));
  const stdout = Math.min(stdoutChars, total - stderrGuarantee);
  const stderr = Math.min(stderrChars, total - stdout);
  return { stdout, stderr };
}

/** `812340` -> `812,340`, without depending on the host's locale data. */
export function formatCount(value: number): string {
  return Math.trunc(Math.max(0, value))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** `5000000` -> `5 MB`, for the sentence that names the companion's own cap. */
export function formatByteCap(bytes: number): string {
  if (bytes >= 1_000_000) {
    const mb = bytes / 1_000_000;
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1_000) {
    const kb = bytes / 1_000;
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} kB`;
  }
  return `${formatCount(bytes)} bytes`;
}

/** `1800000` -> `30 min`, for the sentence that names how long paging works. */
export function formatRetention(retainMs: number): string {
  const minutes = Math.round(retainMs / 60_000);
  if (minutes >= 120 && minutes % 60 === 0) {
    return `${minutes / 60} hours`;
  }
  return `${minutes} min`;
}
