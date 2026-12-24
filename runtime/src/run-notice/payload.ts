/**
 * What a finished run may say about itself when it posts to its session's
 * notice URL (`mint.ts`), read strictly where it enters. The URL is the only
 * credential, so whoever holds it is treated as outside: they choose among a
 * few fields of fixed shape, never free text, and the runtime writes the
 * notice's words itself (`notice.ts`). A harness acts on that notice with its
 * shell, so nothing a poster sends may read as an instruction.
 *
 * Every field is optional but `status`. An unknown field is ignored; a known
 * one with a value outside its shape refuses the whole post, naming the field,
 * so a broken reporter is seen rather than half-heard.
 */

export const RUN_RESULT_STATUSES = ["pass", "fail", "error", "stopped"] as const;
export type RunResultStatus = (typeof RUN_RESULT_STATUSES)[number];

export type RunResult = {
  status: RunResultStatus;
  /** The command's exit code. */
  rc?: number;
  /** The commit the run checked. */
  sha?: string;
  /** The runner it ran on, by its name in the runners' hosts file. */
  runner?: string;
  /** How long the run took. */
  seconds?: number;
  /** The log's path on the machine that started the run. */
  log?: string;
  /** The task the run was for. */
  task?: string;
  /** A short label of what ran (`tsgo`, `check-landing`); spaces arrive as hyphens. */
  check?: string;
};

const SHAPES = {
  sha: /^[0-9a-f]{7,40}$/,
  runner: /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/,
  log: /^[A-Za-z0-9._/@:+-]{1,300}$/,
  task: /^[A-Za-z0-9._#:/-]{1,80}$/,
  check: /^[A-Za-z0-9 ._#:/()+-]{1,80}$/,
} as const;

const INTEGERS = {
  rc: { min: 0, max: 255 },
  seconds: { min: 0, max: 7 * 24 * 60 * 60 },
} as const;

export type RunResultRead = { ok: true; result: RunResult } | { ok: false; error: string };

function isStatus(value: unknown): value is RunResultStatus {
  return typeof value === "string" && (RUN_RESULT_STATUSES as readonly string[]).includes(value);
}

/** Pure. The run's result as posted, or why the post is refused. */
export function readRunResult(payload: Record<string, unknown>): RunResultRead {
  if (!isStatus(payload.status)) {
    return { ok: false, error: `status must be one of ${RUN_RESULT_STATUSES.join(", ")}` };
  }
  const result: RunResult = { status: payload.status };
  for (const [field, { min, max }] of Object.entries(INTEGERS) as [
    keyof typeof INTEGERS,
    { min: number; max: number },
  ][]) {
    const value = payload[field];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      return { ok: false, error: `${field} must be a whole number from ${min} to ${max}` };
    }
    result[field] = value;
  }
  for (const [field, shape] of Object.entries(SHAPES) as [keyof typeof SHAPES, RegExp][]) {
    const value = payload[field];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string" || !shape.test(value)) {
      return { ok: false, error: `${field} has characters or a length it may not have` };
    }
    // A label is shown in a sentence, so it stays one token: spaces are still accepted, so existing reporters keep
    // working, but each run of them becomes one hyphen, and none is kept at its ends.
    const shown = field === "check" ? value.trim().replace(/ +/g, "-") : value;
    if (shown) {
      result[field] = shown;
    }
  }
  return { ok: true, result };
}
