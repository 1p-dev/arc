/**
 * Antigravity CLI's Google quota, read from agy itself on the paired computer its session runs on (Frank, 26 Nov 2026:
 * usage is read from agy, never by Arc calling Google), and the resting state it puts that sign-in in.
 *
 * Arc never runs agy's headless mode (`agy -p`) on its own (Google's staff answer of 2 Nov 2026 names "wrapping CLI
 * headless mode (agy -p) inside third-party coding agents on consumer plans" as unsupported), so Arc makes no quota read
 * of its own. What it holds is the last stored read of agy's `/usage` answer (groups of models, each with buckets, a
 * weekly limit and a 5-hour one, that say what fraction is left and when they reset; a reset time of 1970 means the
 * bucket is unused), shown with its age, and what the turns themselves report.
 *
 * Resting: Arc's harness pool (`gateway/harness-pool`) rests Arc's own accounts, and Antigravity CLI has none, so its
 * resting state is a small store of its own, keyed by the computer: agy keeps one sign-in per computer, which every
 * Antigravity agent there shares, so a rest holds for all of them.
 * When the bucket group that serves the session's model is at or near empty, or a turn failed on a Google limit, that
 * sign-in rests until the bucket resets: a new session refuses to start, and a turn of a running one is refused, saying
 * so. The resting state and each sign-in's last read are kept in a small file in the state dir, so a gateway restart
 * keeps both (`acp/harness-client/antigravity/quota-store.ts`); the status corner's usage tile for the sign-in is drawn from them.
 */

import type { MachineSignInStatus } from "../../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import {
  antigravityResting,
  readAgySignIn,
  resetAntigravityRestingForTests,
  setAntigravityResting,
} from "./quota-store.js";

const log = createSubsystemLogger("acp/antigravity-quota");

/**
 * How long a turn's Google limit rests the sign-in when no stored read says when its bucket resets: the next turn after
 * it tries again, and a limit then rests it again.
 */
export const AGY_LIMIT_REST_FALLBACK_MS = 15 * 60_000;
/** A bucket with this fraction left or less is at its limit. */
export const AGY_QUOTA_NEAR_EMPTY = 0.005;
/** The longest stored `/usage` answer taken: it is a few hundred bytes. */
export const AGY_QUOTA_MAX_BYTES = 64 * 1024;
const MAX_GROUPS = 16;
const MAX_BUCKETS = 16;
const MAX_TEXT = 200;

export type AgyQuotaBucket = {
  id: string;
  /** `weekly`, `5h`, ... as agy names it. */
  window?: string;
  /** 0 to 1. */
  remainingFraction: number;
  /** When it resets, in ms; none for an unused bucket (agy says 1970) or one that names no time. */
  resetsAt?: number;
};

export type AgyQuotaGroup = {
  name: string;
  /** The model names agy lists for the group ("Models within this group: ..."), as it writes them. */
  models: string[];
  buckets: AgyQuotaBucket[];
};

export type AgyQuota = { readAt: number; groups: AgyQuotaGroup[] };

export type AgyResting = { until: number; reason: string };

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT) : undefined;
}

/** A reset time after 1 Jan 2000, in ms; agy's 1970 (an unused bucket) and anything unreadable are none. */
function resetTime(value: unknown): number | undefined {
  const raw = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(raw) && raw > Date.UTC(2000, 0, 1) ? raw : undefined;
}

function readBucket(value: unknown): AgyQuotaBucket | undefined {
  if (!isFields(value)) {
    return undefined;
  }
  const id = text(value.id);
  const fraction = value.remaining_fraction;
  if (!id || typeof fraction !== "number" || !Number.isFinite(fraction)) {
    return undefined;
  }
  const window = text(value.window);
  const resetsAt = resetTime(value.reset_time);
  return {
    id,
    ...(window ? { window } : {}),
    remainingFraction: Math.min(1, Math.max(0, fraction)),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function groupModels(description: string | undefined): string[] {
  const listed = description?.replace(/^.*?:/u, "") ?? "";
  return listed
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, MAX_GROUPS);
}

/**
 * agy's `/usage` answer, or none: bounded, read field by field, unknown fields ignored. Never throws. A failed command
 * (`status` other than `SUCCESS`) and an answer with no bucket are none.
 */
export function parseAgyUsage(answer: string, now: number): AgyQuota | undefined {
  if (answer.length > AGY_QUOTA_MAX_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return undefined;
  }
  if (!isFields(parsed) || parsed.status !== "SUCCESS" || !isFields(parsed.command)) {
    return undefined;
  }
  const data = parsed.command.data;
  const rawGroups = isFields(data) && Array.isArray(data.groups) ? data.groups.slice(0, MAX_GROUPS) : [];
  const groups = rawGroups.flatMap((group: unknown): AgyQuotaGroup[] => {
    if (!isFields(group) || !Array.isArray(group.buckets)) {
      return [];
    }
    const buckets = group.buckets.slice(0, MAX_BUCKETS).flatMap((bucket: unknown) => {
      const read = readBucket(bucket);
      return read ? [read] : [];
    });
    if (buckets.length === 0) {
      return [];
    }
    return [{ name: text(group.name) ?? "Models", models: groupModels(text(group.description)), buckets }];
  });
  return groups.length > 0 ? { readAt: now, groups } : undefined;
}

/** A model's name as letters and digits only: `gemini-3.8-flash` and "Gemini 3.8 Flash" are both `gemini38flash`. */
function plain(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

/**
 * The groups that serve `model`: those that list it, or whose name names its family (`claude-...` in "Claude and GPT
 * models"). With no model, or one no group names, every group: the sign-in rests only when all of them say so.
 */
export function agyGroupsForModel(
  quota: AgyQuota,
  model: string | undefined,
): { groups: AgyQuotaGroup[]; all: boolean } {
  const wanted = model ? plain(model) : "";
  const family = model?.toLowerCase().match(/^[a-z]+/u)?.[0];
  if (wanted) {
    const listed = quota.groups.filter((group) =>
      group.models.some((name) => {
        const listedName = plain(name);
        return listedName !== "" && (wanted.includes(listedName) || listedName.includes(wanted));
      }),
    );
    if (listed.length > 0) {
      return { groups: listed, all: false };
    }
    const named = family ? quota.groups.filter((group) => group.name.toLowerCase().includes(family)) : [];
    if (named.length > 0) {
      return { groups: named, all: false };
    }
  }
  return { groups: quota.groups, all: true };
}

/**
 * Until when the sign-in rests, from a read, or none. A bucket of the model's group at or near empty rests it until
 * that bucket resets (the latest of them, when several are: all must reset before a turn can run). Read for no model
 * in particular, it rests only when every group is out. After a turn that failed on a Google limit with no bucket
 * near empty, it rests until the soonest reset of a bucket the model's group has used. A bucket that names no reset
 * time rests nothing: Arc does not guess when it ends.
 */
export function agyRestingFrom(params: {
  quota: AgyQuota;
  model?: string;
  limitHit?: boolean;
  now: number;
}): AgyResting | undefined {
  const { groups, all } = agyGroupsForModel(params.quota, params.model);
  const out = (group: AgyQuotaGroup) =>
    group.buckets.filter(
      (bucket) =>
        bucket.remainingFraction <= AGY_QUOTA_NEAR_EMPTY &&
        bucket.resetsAt !== undefined &&
        bucket.resetsAt > params.now,
    );
  const outBy = groups.map(out);
  const resting = all ? outBy.every((buckets) => buckets.length > 0) : outBy.some((buckets) => buckets.length > 0);
  if (resting) {
    const buckets = outBy.flat();
    const until = Math.max(...buckets.map((bucket) => bucket.resetsAt as number));
    const which = buckets.find((bucket) => bucket.resetsAt === until);
    return { until, reason: `${which?.window ?? which?.id ?? "usage"}-limit` };
  }
  if (params.limitHit) {
    const used = groups
      .flatMap((group) => group.buckets)
      .filter(
        (bucket) => bucket.remainingFraction < 1 && bucket.resetsAt !== undefined && bucket.resetsAt > params.now,
      );
    if (used.length > 0) {
      const until = Math.min(...used.map((bucket) => bucket.resetsAt as number));
      const which = used.find((bucket) => bucket.resetsAt === until);
      return { until, reason: `${which?.window ?? which?.id ?? "usage"}-limit` };
    }
  }
  return undefined;
}

/** One line of what a read said, for a session's status: each group's buckets as percent left and their resets. */
export function agyQuotaSummary(quota: AgyQuota): string {
  return quota.groups
    .map((group) => {
      const buckets = group.buckets.map((bucket) => {
        const left = `${Math.round(bucket.remainingFraction * 1000) / 10}% left`;
        const resets = bucket.resetsAt ? `, resets ${new Date(bucket.resetsAt).toISOString()}` : "";
        return `${bucket.window ?? bucket.id} ${left}${resets}`;
      });
      return `${group.name}: ${buckets.join("; ")}`;
    })
    .join(" | ");
}

// ---- Resting state, by harness agent and computer: kept in the state dir (`acp/harness-client/antigravity/quota-store.ts`) ----

export { antigravityResting, resetAntigravityRestingForTests, setAntigravityResting };

/** The sentence a start or a turn is refused with while the sign-in rests; none while it can run. */
export function antigravityRestingRefusal(params: {
  agentId: string;
  computer: { name: string; nodeId: string };
  now: number;
  /** What was refused: a session's start, or a turn of a running one. */
  refused: "start" | "turn";
}): string | undefined {
  const found = antigravityResting({ agentId: params.agentId, nodeId: params.computer.nodeId, now: params.now });
  if (!found) {
    return undefined;
  }
  return `Antigravity CLI on ${params.computer.name} is at its Google limit until ${new Date(found.until).toISOString()} (${found.reason}), so ${params.refused === "start" ? "its session was not started" : "this turn was not sent"}. It can run again after that time.`;
}

/**
 * Whether a failed prompt's error is a Google limit, by its record and never its words: JSON-RPC code 429, or a
 * `RESOURCE_EXHAUSTED` status, code or reason in its data.
 */
export function isAgyLimitFailure(error: unknown): boolean {
  if (!isFields(error)) {
    return false;
  }
  if (error.rpcCode === 429) {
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
export type AgySignInEvent =
  | { kind: "failed"; status: AgySignInFailure }
  | { kind: "turn-ok" }
  | { kind: "resting"; rest: AgyResting };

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

// ---- One session's limits ----

export type AgyQuotaWatchDeps = {
  now: () => number;
  /** The session's model now, by the harness's own id, when it has said. */
  model: () => string | undefined;
  /**
   * What the session's turns found out about the sign-in, for its account (`acp/harness-client/antigravity/account.ts`); none keeps no
   * account. Called without waiting, and never throws into the watch.
   */
  onSignIn?: (event: AgySignInEvent) => unknown;
};

/**
 * One session's view of its sign-in's limits. It runs nothing on the computer: it reads the last stored `/usage` answer
 * for the sign-in, and when a turn fails on a Google limit it rests the sign-in until the bucket that serves the
 * session's model resets, as that read says, or for `AGY_LIMIT_REST_FALLBACK_MS` when no read says.
 */
export class AgyQuotaWatch {
  constructor(
    private readonly where: { sessionKey: string; agentId: string; nodeId: string },
    private readonly deps: AgyQuotaWatchDeps,
  ) {}

  /** The last stored read for this sign-in, of whatever age; none when there was never one. */
  get latest(): AgyQuota | undefined {
    return readAgySignIn({ agentId: this.where.agentId, nodeId: this.where.nodeId })?.quota;
  }

  /** A turn failed: a Google limit rests the sign-in; any other failure changes nothing. */
  afterFailure(limitHit: boolean): void {
    if (!limitHit) {
      return;
    }
    const { sessionKey, agentId, nodeId } = this.where;
    const now = this.deps.now();
    let model: string | undefined;
    try {
      model = this.deps.model();
    } catch {
      model = undefined;
    }
    const latest = this.latest;
    const rest = (latest
      ? agyRestingFrom({ quota: latest, ...(model ? { model } : {}), limitHit: true, now })
      : undefined) ?? {
      until: now + AGY_LIMIT_REST_FALLBACK_MS,
      reason: "limit",
    };
    setAntigravityResting({ agentId, nodeId, resting: rest });
    log.info(
      `evt=agy-quota-resting session=${sessionKey} until=${new Date(rest.until).toISOString()} reason=${rest.reason}`,
    );
    // The whole account rests with it unless the stored read shows another group with room: then only the models of
    // the group that ran out wait, and the account stays available.
    const whole = latest ? agyRestingFrom({ quota: latest, now }) : rest;
    if (whole) {
      this.tell({ kind: "resting", rest: whole });
    }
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
