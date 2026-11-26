/**
 * Antigravity CLI's Google quota, read from agy itself on the paired computer its session runs on (Frank, 26 Nov 2026:
 * usage is read from agy, never by Arc calling Google), and the resting state it puts that sign-in in.
 *
 * The read is one fixed command, `agy -p /usage --output-format json`, run through the computer's Sidekick stream as
 * the account Sidekick runs as (where agy's sign-in is), never through a shell and with nothing of a person's in it
 * (`computer-node-script.ts`). It costs no tokens. Its answer lists groups of models, each with buckets (a weekly limit,
 * a 5-hour one) that say what fraction is left and when they reset; a reset time of 1970 means the bucket is unused.
 * It is read when a session starts, after a turn fails, and at most every 15 minutes while the session runs. A read
 * that fails, or an answer that is junk or too long, changes nothing and never reaches a turn.
 *
 * Resting: Arc's harness pool (`gateway/harness-pool`) rests Arc's own accounts, and Antigravity CLI has none, so its
 * resting state is a small store of its own, keyed by the computer: agy keeps one sign-in per computer, which every
 * Antigravity agent there shares, so a rest holds for all of them.
 * When the bucket group that serves the session's model is at or near empty, or a turn failed on a Google limit, that
 * sign-in rests until the bucket resets: a new session refuses to start, and a turn of a running one is refused, saying
 * so. The resting state and each sign-in's last read are kept in a small file in the state dir, so a gateway restart
 * keeps both (`antigravity-quota-store.ts`); the status corner's usage tile for the sign-in is drawn from them.
 */

import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  antigravityResting,
  recordAgyQuota,
  resetAntigravityRestingForTests,
  setAntigravityResting,
} from "./antigravity-quota-store.js";
import { withComputerCli } from "./computer-cli.js";
import { runComputerCommand } from "./computer-node-script.js";
import type { AcpTransport } from "./transport.js";

const log = createSubsystemLogger("acp/antigravity-quota");

/**
 * The one command the read runs: fixed, never built from anything else. `agy` is launched by the absolute path Arc
 * found for it on the computer (`computer-cli.ts`), as its ACP adapter is.
 */
export const AGY_USAGE_COMMAND = { command: "agy", args: ["-p", "/usage", "--output-format", "json"] } as const;

/** At most one read every 15 minutes while a session runs. */
export const AGY_QUOTA_READ_EVERY_MS = 15 * 60_000;
/** After a failed turn, a read at most once a minute, so a run of failures is not a run of reads. */
export const AGY_QUOTA_AFTER_FAILURE_GAP_MS = 60_000;
/** A bucket with this fraction left or less is at its limit. */
export const AGY_QUOTA_NEAR_EMPTY = 0.005;
/** How long the read may print: its answer is a few hundred bytes. */
export const AGY_QUOTA_MAX_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 30_000;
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

// ---- Resting state, by harness agent and computer: kept in the state dir (`antigravity-quota-store.ts`) ----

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

// ---- One session's reads ----

export type AgyQuotaWatchDeps = {
  /** Runs the fixed command on the session's computer and answers what it printed; throws when it could not. */
  run: () => Promise<{ code: number | null; answer: string }>;
  now: () => number;
  /** The session's model now, by the harness's own id, when it has said. */
  model: () => string | undefined;
};

/**
 * The quota reads of one session of Antigravity CLI: at its start, at most every 15 minutes while it runs, and after a
 * failed turn (at most once a minute). One read at a time; each sets or clears the resting state of its agent and
 * computer. Never throws, and never holds up a turn: a read runs beside it.
 */
export class AgyQuotaWatch {
  private lastReadAt: number | undefined;
  private inFlight: Promise<void> | undefined;
  private limitHit = false;
  latest: AgyQuota | undefined;

  constructor(
    private readonly where: { sessionKey: string; agentId: string; nodeId: string },
    private readonly deps: AgyQuotaWatchDeps,
  ) {}

  /** A read when none was made yet, or the last is 15 minutes old. Answers the read when one starts. */
  readIfDue(): Promise<void> | undefined {
    const now = this.deps.now();
    if (this.lastReadAt !== undefined && now - this.lastReadAt < AGY_QUOTA_READ_EVERY_MS) {
      return undefined;
    }
    return this.read();
  }

  /** A turn failed: a read, unless one ran in the last minute; a Google limit is remembered for the next read. */
  afterFailure(limitHit: boolean): Promise<void> | undefined {
    this.limitHit ||= limitHit;
    const now = this.deps.now();
    if (this.lastReadAt !== undefined && now - this.lastReadAt < AGY_QUOTA_AFTER_FAILURE_GAP_MS) {
      // Read too recently to read again; a limit still rests the sign-in from that read.
      if (limitHit && this.latest && !this.inFlight) {
        this.decide(this.latest, now);
      }
      return undefined;
    }
    return this.read();
  }

  private read(): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.lastReadAt = this.deps.now();
    this.inFlight = this.readOnce().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async readOnce(): Promise<void> {
    const { sessionKey } = this.where;
    try {
      const { code, answer } = await this.deps.run();
      const now = this.deps.now();
      const quota = code === 0 ? parseAgyUsage(answer, now) : undefined;
      if (!quota) {
        log.info(`evt=agy-quota-unread session=${sessionKey} exit=${code ?? "none"} bytes=${answer.length}`);
        return;
      }
      this.latest = quota;
      recordAgyQuota({ agentId: this.where.agentId, nodeId: this.where.nodeId, quota });
      this.decide(quota, now);
    } catch (error) {
      log.info(
        `evt=agy-quota-unread session=${sessionKey} error=${JSON.stringify((error instanceof Error ? error.message : String(error)).slice(0, 200))}`,
      );
    }
  }

  private decide(quota: AgyQuota, now: number): void {
    const { sessionKey, agentId, nodeId } = this.where;
    const limitHit = this.limitHit;
    this.limitHit = false;
    let model: string | undefined;
    try {
      model = this.deps.model();
    } catch {
      model = undefined;
    }
    const rest = agyRestingFrom({ quota, ...(model ? { model } : {}), limitHit, now });
    setAntigravityResting({ agentId, nodeId, resting: rest });
    if (rest) {
      log.info(
        `evt=agy-quota-resting session=${sessionKey} until=${new Date(rest.until).toISOString()} reason=${rest.reason}`,
      );
    }
  }
}

/**
 * The read itself, over the session's computer: the fixed command, by agy's path found there, in its folder there when
 * it has one.
 */
export async function runAgyUsage(params: {
  transport: AcpTransport;
  computer: { nodeId: string; name: string };
  cwd?: string;
}): Promise<{ code: number | null; answer: string }> {
  return await withComputerCli(
    ANTIGRAVITY_HARNESS,
    { transport: params.transport, computer: params.computer },
    async (command) => {
      const { code, answer } = await runComputerCommand({
        transport: params.transport,
        command,
        args: AGY_USAGE_COMMAND.args,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        maxAnswerBytes: AGY_QUOTA_MAX_BYTES,
        timeoutMs: READ_TIMEOUT_MS,
      });
      return { code, answer };
    },
  );
}
