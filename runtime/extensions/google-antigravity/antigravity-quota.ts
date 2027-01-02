/**
 * Antigravity CLI's Google limits, read-only `agy usage --json` parsing (1.5.30+), and what a session's opens and
 * turns say of its sign-in.
 *
 * Reactive limits: a turn that fails on a Google limit rests the sign-in's account (its usage cooldown, the one store
 * of that state, which Accounts and the harness pool read) until the reset Google's refusal names ("Resets in 2h54m"),
 * or for `AGY_LIMIT_REST_FALLBACK_MS` when it names none.
 *
 * Proactive quota reads (agy 1.5.30+): `agy usage --json` runs read-only on each paired computer itself (never per
 * turn, never on another machine) and returns per-group weekly and 5-hour remaining fractions and reset times.
 * Older agy builds or command failures parse as undefined ("not reported") and change nothing.
 */

import type {
  MachineSignInStatus,
  ProviderHarnessQuotaBucket,
  ProviderHarnessQuotaGroup,
  ProviderHarnessSignInChange,
  ProviderHarnessSignInRest,
} from "player-one/plugin-sdk/provider-sign-in";

/**
 * How long a Google limit rests the sign-in when Google's refusal names no reset: the next turn after this tries again,
 * and a limit then rests it again.
 */
export const AGY_LIMIT_REST_FALLBACK_MS = 15 * 60_000;

export type AgyResting = ProviderHarnessSignInRest;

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
/**
 * The same refusal for the models of other makers that Antigravity serves (Claude, GPT), which have a quota of their
 * own: the sign-in's Gemini models still run ("Third-party quota reached. Please switch to Gemini models ...").
 */
const AGY_THIRD_PARTY_QUOTA_SENTENCE = "Third-party quota reached";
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
    message.includes(AGY_THIRD_PARTY_QUOTA_SENTENCE) ||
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

/**
 * Whether a Google limit is the whole sign-in's, so its account rests. The other makers' models running out is not: a
 * rest would stop the Gemini models too.
 */
export function agyLimitRestsSignIn(error: unknown): boolean {
  return isAgyLimitFailure(error) && !messageOf(error).includes(AGY_THIRD_PARTY_QUOTA_SENTENCE);
}

/**
 * Whether the limit is known only from the last line of the turn's own text, which is how agy ends a turn at one: the
 * model can write the same line, so its rest waits for the quota read on the computer.
 */
export function isAgyLimitSaidInReply(error: unknown): boolean {
  return isAgyLimitFailure(error) && messageOf(error).trimStart().startsWith("⚠");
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

/** What a session's turns found out about the sign-in, for its account. */
export type AgySignInEvent = Exclude<ProviderHarnessSignInChange, { kind: "told" } | { kind: "plan" }>;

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

// ---- Read-only `agy usage --json` (1.5.30+) ----

const MAX_USAGE_JSON_BYTES = 256 * 1024;
const MAX_GROUP_NAME_LEN = 120;
const MAX_GROUP_DESC_LEN = 400;
const MAX_BUCKET_LABEL_LEN = 120;

function boundedText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

function normalizeAgyGroupId(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) {
    return "gemini";
  }
  if (lower.includes("claude") || lower.includes("gpt")) {
    return "claude-gpt";
  }
  const slug = lower.replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug || "group";
}

function bucketSortOrder(window: string): number {
  const lower = window.toLowerCase();
  if (lower === "5h") {
    return 0;
  }
  if (lower === "weekly") {
    return 1;
  }
  return 2;
}

/**
 * Parses `agy usage --json` stdout (agy 1.5.30+) into normalized per-group buckets.
 * Returns `undefined` for older agy versions, non-usage commands, failed statuses, or malformed JSON so callers show
 * "not reported" and change nothing.
 */
export function parseAgyUsageJson(stdout: string): ProviderHarnessQuotaGroup[] | undefined {
  if (typeof stdout !== "string") {
    return undefined;
  }
  const trimmed = stdout.trim();
  if (!trimmed || trimmed.length > MAX_USAGE_JSON_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isFields(parsed)) {
    return undefined;
  }
  if (typeof parsed.status !== "string" || parsed.status.trim().toUpperCase() !== "SUCCESS") {
    return undefined;
  }
  const command = isFields(parsed.command) ? parsed.command : undefined;
  if (command?.name !== "usage") {
    return undefined;
  }
  const data = isFields(command.data) ? command.data : undefined;
  if (!Array.isArray(data?.groups)) {
    return undefined;
  }

  const groups: ProviderHarnessQuotaGroup[] = [];
  for (const rawGroup of data.groups) {
    if (!isFields(rawGroup)) {
      continue;
    }
    const name = boundedText(rawGroup.name, MAX_GROUP_NAME_LEN);
    if (!name || !Array.isArray(rawGroup.buckets)) {
      continue;
    }
    const id = normalizeAgyGroupId(name);
    const description = boundedText(rawGroup.description, MAX_GROUP_DESC_LEN);
    const buckets: ProviderHarnessQuotaBucket[] = [];
    for (const rawBucket of rawGroup.buckets) {
      if (!isFields(rawBucket)) {
        continue;
      }
      const rawFraction = rawBucket.remaining_fraction;
      if (typeof rawFraction !== "number" || !Number.isFinite(rawFraction)) {
        continue;
      }
      const remainingFraction = Math.min(1, Math.max(0, rawFraction));
      const remainingPercent = Math.round(remainingFraction * 100);
      const usedPercent = 100 - remainingPercent;
      const window = boundedText(rawBucket.window, 40) ?? "limit";
      const bucketId = boundedText(rawBucket.id, MAX_BUCKET_LABEL_LEN) ?? `${id}-${window}`;
      const bucketName = boundedText(rawBucket.name, MAX_BUCKET_LABEL_LEN) ?? window;
      const resetRaw = typeof rawBucket.reset_time === "string" ? rawBucket.reset_time.trim() : "";
      const resetParsed = resetRaw ? Date.parse(resetRaw) : Number.NaN;
      const resetAt = Number.isFinite(resetParsed) ? resetParsed : undefined;
      buckets.push({
        id: bucketId,
        name: bucketName,
        window,
        remainingFraction,
        remainingPercent,
        usedPercent,
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    }
    if (buckets.length === 0) {
      continue;
    }
    buckets.sort((a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window));
    groups.push({
      id,
      name,
      ...(description ? { description } : {}),
      buckets,
    });
  }

  return groups.length > 0 ? groups : undefined;
}

/**
 * Selects the quota group governing a new start on `model` (Gemini by default, since Antigravity's default models are
 * Gemini 4 Neon / Hydrogen; Claude/GPT models map to the third-party group).
 */
export function agyQuotaGroupForModel(
  model: string | undefined,
  groups: readonly ProviderHarnessQuotaGroup[],
): ProviderHarnessQuotaGroup | undefined {
  if (groups.length === 0) {
    return undefined;
  }
  const raw = (model ?? "").trim().toLowerCase();
  const withoutProvider = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const bare = withoutProvider.replace(/\[[^\]]*\]$/u, "");
  const isThirdParty =
    bare.startsWith("claude") || bare.startsWith("gpt") || bare.startsWith("o1") || bare.startsWith("o3");
  if (isThirdParty) {
    return groups.find(
      (g) =>
        g.id === "claude-gpt" ||
        /\b(?:claude|gpt)\b/iu.test(g.name) ||
        g.buckets.some((b) => b.id.toLowerCase().startsWith("3p-")),
    );
  }
  return groups.find(
    (g) =>
      g.id === "gemini" ||
      /\bgemini\b/iu.test(g.name) ||
      g.buckets.some((b) => b.id.toLowerCase().startsWith("gemini-")),
  );
}

/** Formats parsed Antigravity quota groups into `UsageWindow` rows matching `ui/src/lib/machineSignIn.ts`. */
export function agyQuotaWindows(
  groups: readonly ProviderHarnessQuotaGroup[],
  now: number,
): Array<{
  label: string;
  usedPercent: number;
  resetAt?: number;
  accountWide: false;
  blocked?: boolean;
}> {
  const windows: Array<{
    label: string;
    usedPercent: number;
    resetAt?: number;
    accountWide: false;
    blocked?: boolean;
  }> = [];
  for (const group of groups) {
    for (const bucket of group.buckets) {
      const lower = bucket.window.toLowerCase();
      const span = lower === "weekly" ? "Week" : lower === "5h" ? "5h" : bucket.window;
      const activeEmpty = bucket.remainingPercent <= 0 && (bucket.resetAt === undefined || bucket.resetAt > now);
      windows.push({
        label: `${group.name} · ${span}`,
        usedPercent: bucket.usedPercent,
        ...(bucket.resetAt !== undefined ? { resetAt: bucket.resetAt } : {}),
        accountWide: false,
        ...(activeEmpty ? { blocked: true } : {}),
      });
    }
  }
  return windows;
}

// ---- One session's view of its sign-in ----

export type AgyQuotaWatchDeps = {
  now: () => number;
  /**
   * What the session's turns found out about the sign-in, for its account; none keeps no account. Called without
   * waiting, and never throws into the watch.
   */
  onSignIn?: (event: AgySignInEvent) => unknown;
  /** Optional logger for rest events. */
  logInfo?: (line: string) => void;
};

/**
 * One session's view of its sign-in. It runs nothing on the computer and keeps nothing itself: a turn that fails on a
 * Google limit rests the account until the reset Google names (or `AGY_LIMIT_REST_FALLBACK_MS`), a turn that ends well
 * says the sign-in works, and a failure of the sign-in itself is the account's status.
 */
export class AgyQuotaWatch {
  constructor(
    private readonly where: { sessionKey: string },
    private readonly deps: AgyQuotaWatchDeps,
  ) {}

  /** `saidInReply`: the limit is known only from the turn's text (`isAgyLimitSaidInReply`). */
  afterFailure(limitHit: boolean, resetInMs?: number, saidInReply = false): void {
    if (!limitHit) {
      return;
    }
    const now = this.deps.now();
    const until = now + (resetInMs ?? AGY_LIMIT_REST_FALLBACK_MS);
    const rest: AgyResting = {
      until,
      reason: "limit",
      ...(saidInReply ? { untilIfUnread: Math.min(until, now + AGY_LIMIT_REST_FALLBACK_MS) } : {}),
    };
    this.deps.logInfo?.(
      `evt=agy-quota-resting session=${this.where.sessionKey} until=${new Date(rest.until).toISOString()} reason=${rest.reason}`,
    );
    this.tell({ kind: "resting", rest });
  }

  afterSuccess(): void {
    this.tell({ kind: "turn-ok" });
  }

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
