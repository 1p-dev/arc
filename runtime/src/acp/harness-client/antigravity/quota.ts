/**
 * Antigravity CLI's Google limits, and what a session's opens and turns say of its sign-in.
 *
 * Google shares no quota left with apps like Arc: agy 1.5.18 gives none over ACP and keeps none on disk (27 Nov 2026),
 * and Arc never runs agy's headless mode (`agy -p`; Google's staff answer of 2 Nov 2026 names "wrapping CLI headless mode
 * (agy -p) inside third-party coding agents on consumer plans" as unsupported). So Arc reads no quota. What it has is
 * what each turn reports it used, and Google's own limit errors: a turn that fails on one rests the sign-in's account
 * (`account.ts`, its usage cooldown, the one store of that state, which Accounts and the harness pool read) until the
 * reset Google's refusal names ("Resets in 2h54m"), or for `AGY_LIMIT_REST_FALLBACK_MS` when it names none.
 */

import type { HarnessSignInChange, HarnessSignInRest } from "../../../agents/harnesses/types.js";
import type { MachineSignInStatus } from "../../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";

const log = createSubsystemLogger("acp/antigravity-quota");

/**
 * How long a Google limit rests the sign-in when Google's refusal names no reset: the next turn after this tries again,
 * and a limit then rests it again.
 */
export const AGY_LIMIT_REST_FALLBACK_MS = 15 * 60_000;

export type AgyResting = HarnessSignInRest;

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Google's status codes for a spent quota, as agy puts them in an error's message. */
const AGY_LIMIT_CODES = /\b(?:MODEL_)?QUOTA_EXHAUSTED\b|\bRESOURCE_EXHAUSTED\b/u;
/** The sentence agy ends a turn with when the model's quota is spent (agy 1.5.18; the lead, 27 Nov 2026). */
const AGY_LIMIT_SENTENCE = "You have exhausted your quota on this model.";
/**
 * Google's own refusal when a plan's quota for a model group is spent (agy 1.5.18, seen 27 Nov 2026 01:47: "Individual
 * quota reached … Resets in 2h54m"). Google's fixed wording, never a person's.
 */
const AGY_QUOTA_REACHED_SENTENCE = "Individual quota reached";
/** Google's "Resets in 2h54m" in that refusal: the wait it names, in its own fixed form. */
const AGY_RESETS_IN = /\bResets in ((?:\s*\d+\s*[dhms])+)\b/u;
/** The longest wait read from Google's text: Google's longest window is a week. */
const AGY_MAX_RESET_MS = 7 * 24 * 60 * 60_000;
/** How much of a message is looked at: agy's own is a line or two. */
const MAX_LIMIT_TEXT = 4096;

/**
 * Whether a failed prompt's error is a Google limit. By its record: JSON-RPC code 429, or a `RESOURCE_EXHAUSTED` status,
 * code or reason in its data. Or by what agy puts in its message, which carries no record of its own: Google's
 * `QUOTA_EXHAUSTED`, `MODEL_QUOTA_EXHAUSTED` or `RESOURCE_EXHAUSTED` code, or agy's fixed "You have exhausted your quota
 * on this model." Those are Google's and agy's own fixed strings, never a person's words.
 */
export function isAgyLimitFailure(error: unknown): boolean {
  if (!isFields(error)) {
    return false;
  }
  if (error.rpcCode === 429) {
    return true;
  }
  const message = messageOf(error);
  if (
    message.includes(AGY_LIMIT_SENTENCE) ||
    message.includes(AGY_QUOTA_REACHED_SENTENCE) ||
    AGY_LIMIT_CODES.test(message)
  ) {
    return true;
  }
  const data = [error.rpcData, error.data].find(isFields);
  if (!data) {
    return false;
  }
  const inner = isFields(data.error) ? data.error : undefined;
  return [data.status, data.code, data.reason, inner?.status, inner?.code, inner?.reason].some(
    (value) => value === "RESOURCE_EXHAUSTED" || value === 429,
  );
}

function messageOf(error: unknown): string {
  if (!isFields(error)) {
    return "";
  }
  return (error instanceof Error ? error.message : typeof error.message === "string" ? error.message : "").slice(
    0,
    MAX_LIMIT_TEXT,
  );
}

/**
 * How long Google says its limit lasts, from its refusal's "Resets in 2h54m" (days, hours, minutes and seconds), or
 * none when it names no wait or an implausible one. This reads Google's fixed text, never a person's words.
 */
export function agyLimitResetMs(error: unknown): number | undefined {
  const found = AGY_RESETS_IN.exec(messageOf(error));
  if (!found?.[1]) {
    return undefined;
  }
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
  let total = 0;
  for (const part of found[1].matchAll(/(\d+)\s*([dhms])/gu)) {
    total += Number(part[1]) * (unit[part[2] ?? ""] ?? 0);
  }
  return total > 0 && total <= AGY_MAX_RESET_MS ? total : undefined;
}

/** A sign-in failure the account records: `expired` (signed out) or `needs-verifying` (Google refused it as not eligible). */
export type AgySignInFailure = Extract<MachineSignInStatus, "expired" | "needs-verifying">;

/** Google's answer for an account not yet eligible for Antigravity, which it asks the person to verify. */
const AGY_NEEDS_VERIFYING_PATTERNS: readonly RegExp[] = [
  /not eligible for (?:google )?antigravity/iu,
  /verify your (?:google )?account/iu,
];

/** agy with no sign-in, or one that no longer holds. */
const AGY_SIGNED_OUT_PATTERNS: readonly RegExp[] = [
  /authentication required/iu,
  /not (?:logged|signed) in/iu,
  /not authenticated/iu,
  /(?:please|you must|need to) (?:log ?in|sign ?in)\b/iu,
  /login required/iu,
];

/** How much of each text is looked at: agy's own message is a line or two. */
const MAX_FAILURE_TEXT = 4096;

/**
 * What a failed turn or open says of the sign-in itself, from agy's words (it gives no code for either): Google's "not
 * eligible for Antigravity ... Verify your account" is `needs-verifying`, a missing or lapsed sign-in ("Authentication
 * required", not logged in) is `expired`, and anything else (a limit, a network failure) is none, so it never changes
 * the account.
 */
export function agySignInFailureOf(texts: readonly (string | undefined)[]): AgySignInFailure | undefined {
  const bounded = texts.flatMap((text) => (typeof text === "string" && text ? [text.slice(0, MAX_FAILURE_TEXT)] : []));
  if (bounded.some((text) => AGY_NEEDS_VERIFYING_PATTERNS.some((pattern) => pattern.test(text)))) {
    return "needs-verifying";
  }
  return bounded.some((text) => AGY_SIGNED_OUT_PATTERNS.some((pattern) => pattern.test(text))) ? "expired" : undefined;
}

/** The same for a failed prompt or open: its message, the adapter's stderr tail and its JSON-RPC data. */
export function agySignInFailureOfError(error: unknown): AgySignInFailure | undefined {
  if (typeof error === "string") {
    return agySignInFailureOf([error]);
  }
  if (!isFields(error) && !(error instanceof Error)) {
    return undefined;
  }
  const fields = error as Fields;
  let data: string | undefined;
  try {
    const raw = fields.rpcData ?? fields.data;
    data = raw === undefined ? undefined : typeof raw === "string" ? raw : JSON.stringify(raw);
  } catch {
    data = undefined;
  }
  const message = error instanceof Error ? error.message : typeof fields.message === "string" ? fields.message : "";
  return agySignInFailureOf([message, typeof fields.stderr === "string" ? fields.stderr : undefined, data]);
}

/**
 * What a session's turns found out about the sign-in, for the account Arc keeps for it (`acp/harness-client/antigravity/account.ts`): a
 * failure of the sign-in itself, a turn that ended well, or a Google limit that rests the whole account.
 */
export type AgySignInEvent = Exclude<HarnessSignInChange, { kind: "told" } | { kind: "plan" }>;

/**
 * The plan agy names for its sign-in in a `session/new` answer, `_meta.antigravity.tier.name` ("Google AI Ultra"; its
 * `initialize` answer advertises it with `agentCapabilities._meta.antigravity.tier: true`, agy 1.5.18). None for an
 * answer that names none, or a name that is not one short line.
 */
export function agyPlanNameOf(answer: unknown): string | undefined {
  const at = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const name = at(at(at(at(answer, "_meta"), "antigravity"), "tier"), "name");
  if (typeof name !== "string") {
    return undefined;
  }
  const trimmed = name.trim();
  return trimmed && trimmed.length <= 80 && !/[\r\n]/u.test(trimmed) ? trimmed : undefined;
}

// ---- One session's view of its sign-in ----

export type AgyQuotaWatchDeps = {
  now: () => number;
  /**
   * What the session's turns found out about the sign-in, for its account (`account.ts`); none keeps no account. Called
   * without waiting, and never throws into the watch.
   */
  onSignIn?: (event: AgySignInEvent) => unknown;
};

/**
 * One session's view of its sign-in. It runs nothing on the computer and keeps nothing itself: a turn that fails on a
 * Google limit rests the account until the reset Google names (or `AGY_LIMIT_REST_FALLBACK_MS`), a turn that ends well says the sign-in works, and a
 * failure of the sign-in itself is the account's status.
 */
export class AgyQuotaWatch {
  constructor(
    private readonly where: { sessionKey: string },
    private readonly deps: AgyQuotaWatchDeps,
  ) {}

  /**
   * A turn failed: a Google limit rests the sign-in's account until the reset Google names, or for
   * `AGY_LIMIT_REST_FALLBACK_MS` when it names none; any other failure changes nothing.
   */
  afterFailure(limitHit: boolean, resetInMs?: number): void {
    if (!limitHit) {
      return;
    }
    const rest = { until: this.deps.now() + (resetInMs ?? AGY_LIMIT_REST_FALLBACK_MS), reason: "limit" };
    log.info(
      `evt=agy-quota-resting session=${this.where.sessionKey} until=${new Date(rest.until).toISOString()} reason=${rest.reason}`,
    );
    this.tell({ kind: "resting", rest });
  }

  /** A turn ended well: the sign-in works, whatever an earlier failure said of it. */
  afterSuccess(): void {
    this.tell({ kind: "turn-ok" });
  }

  /** A turn or an open failed: a failure of the sign-in itself is the account's. */
  noteSignInFailure(error: unknown): void {
    const status = agySignInFailureOfError(error);
    if (status) {
      this.tell({ kind: "failed", status });
    }
  }

  private tell(event: AgySignInEvent): void {
    try {
      void Promise.resolve(this.deps.onSignIn?.(event)).catch(() => undefined);
    } catch {
      // The account is bookkeeping: it never changes how a turn ends.
    }
  }
}
