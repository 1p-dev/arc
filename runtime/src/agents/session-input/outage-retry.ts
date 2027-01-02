/**
 * How long a queued input waits out a model outage (T-1206).
 *
 * Every queued input used to get three attempts, 1 s and 5 s apart. On 6 Dec 2026 a router key rotation left every
 * Claude account failing for about two minutes, and teammate messages sent in that window were dropped after six
 * seconds, with nobody told. A turn whose every model failed for a reason that passes with time (a limit, an
 * overload, a refused key someone is fixing, no usable account) is now kept and tried again slowly:
 *
 * - a backoff: 5 s, 15 s, 30 s, 60 s, then every 5 minutes until the input is an hour old, then every 15;
 * - a window: no retry once the input is 24 hours old (it still gets the ordinary three attempts first).
 *
 * Any other failure (a refused conversation, a missing model, a broken payload) keeps the ordinary three attempts.
 * The reason is the terminal failure's own code, carried from the run (`agent.wait`'s `failoverReason`), never
 * read from its words.
 */

import fs from "node:fs";
import { publishSessionIndexUpdated } from "../../chat-catalog/title-cache.js";
import { type AgentRunWorkKind, noteAgentRunRefusedBeforeWork } from "../../infra/agent-run-work.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { readClientMessageId } from "../../sessions/client-message-id.js";
import { isTypedSystemEntry } from "../../sessions/system-entry-reader.js";
import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";
import { openTranscriptReadWriteSync } from "../../sessions/transcript-file.js";
import { invalidateSessionTranscriptMutation } from "../../sessions/transcript-mutations.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../sessions/transcript-records.js";
import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import { refreshLastReply } from "../../sidebar/last-reply-store.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { isFailedAssistantMessage } from "../session-transcript-repair.js";
import { acquireSessionWriteLock } from "../session-write-lock.js";
import { queueHoldsInput } from "./drain-hold.js";

/** The failover reasons that pass with time, so a queued input waits them out. */
export const OUTAGE_FAILOVER_REASONS: ReadonlySet<string> = new Set([
  "rate_limit",
  "overloaded",
  "timeout",
  "auth",
  "auth_permanent",
  "no_usable_account",
  "model_unavailable_on_account",
  "unknown",
]);

export const OUTAGE_RETRY_WINDOW_MS = 24 * 60 * 60_000;
export const SHORT_OUTAGE_WAIT = { windowMs: 10 * 60_000, maxAttempts: 12 };
/** Above what the window allows with a pull forward at every debounce (24 h / 15 s = 5,760). */
export const OUTAGE_MAX_ATTEMPTS = 6_000;
/** `cooldown_until` of a row that waits out an outage: parked as for an account's reset, with no reset known. */
export const OUTAGE_WAIT_NO_RESET = 0;
const OUTAGE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
/** A pulled-forward retry spends one of the head's attempts; at most one per this long, however many rows arrive. */
export const OUTAGE_PULL_FORWARD_DEBOUNCE_MS = 15_000;

export type OutageRetryPolicy = {
  windowMs: number;
  maxAttempts: number;
  delayMs: (attempts: number, ageMs: number) => number;
  pullForwardDebounceMs: number;
};

export const DEFAULT_OUTAGE_RETRY_POLICY: OutageRetryPolicy = {
  windowMs: OUTAGE_RETRY_WINDOW_MS,
  maxAttempts: OUTAGE_MAX_ATTEMPTS,
  delayMs: (attempts, ageMs) => OUTAGE_RETRY_DELAYS_MS[attempts - 1] ?? (ageMs < 60 * 60_000 ? 5 : 15) * 60_000,
  pullForwardDebounceMs: OUTAGE_PULL_FORWARD_DEBOUNCE_MS,
};

/** A queued turn that ran and failed, with why every model failed when that is how it ended. */
export class SessionInputTurnFailedError extends Error {
  readonly failoverReason?: string;
  /** Epoch ms when the first cooling account resets, when cooldown-only exhaustion put the session in `waiting`. */
  readonly cooldownResetAt?: number;
  /** The code of the error that ended the turn (`infra/run-error-code.ts`), read as an error's own code is. */
  readonly code?: string;
  readonly reclaimed?: boolean;

  constructor(message: string, failoverReason?: string, cooldownResetAt?: number, code?: string, reclaimed?: boolean) {
    super(message);
    this.name = "SessionInputTurnFailedError";
    if (failoverReason) {
      this.failoverReason = failoverReason;
    }
    if (typeof cooldownResetAt === "number" && Number.isFinite(cooldownResetAt) && cooldownResetAt > 0) {
      this.cooldownResetAt = cooldownResetAt;
    }
    if (code) {
      this.code = code;
    }
    this.reclaimed = reclaimed || undefined;
  }
}

/**
 * A queued turn that failed AFTER a tool call, visible assistant output, or
 * unobservable external execution had already started: the queue must settle
 * it without repeating it and tell the person or sending agent that it stopped
 * partway.
 */
export class SessionInputTurnStoppedPartwayError extends Error {
  readonly work: AgentRunWorkKind;
  readonly senderAlreadyTold: boolean;

  constructor(message: string, work: AgentRunWorkKind, opts?: { senderAlreadyTold?: boolean }) {
    super(message);
    this.name = "SessionInputTurnStoppedPartwayError";
    this.work = work;
    this.senderAlreadyTold = opts?.senderAlreadyTold === true;
  }
}

/** True when the turn ended in a known-reset account cooldown wait (T-1210). */
export function readCooldownWaitResetAtFromError(error: unknown, now: number): number | undefined {
  if (
    error instanceof SessionInputTurnFailedError &&
    typeof error.cooldownResetAt === "number" &&
    Number.isFinite(error.cooldownResetAt) &&
    error.cooldownResetAt > now
  ) {
    return error.cooldownResetAt;
  }
  return undefined;
}

export class SessionInputFailureNoticePermanentError extends Error {}

export function isImmediateProviderRefusal(reason?: string | null, error?: string, status?: number): boolean {
  if (!reason || reason === "unknown" || !OUTAGE_FAILOVER_REASONS.has(reason)) {
    return false;
  }
  const code = status ?? (error ? extractLeadingHttpStatus(error.trim())?.code : undefined);
  return reason !== "timeout" || code === 502 || code === 503;
}

// Written only by Pi / embedded runner inside the session lane (never by picker or sessions.patch).
const RUN_META = new Set(["model_change", "thinking_level_change", "model-snapshot", "thinking-snapshot"]);
const statKey = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const msgOf = (r: Record<string, unknown>) =>
  r.type === "message" && r.message && typeof r.message === "object"
    ? (r.message as Record<string, unknown>)
    : undefined;

function isSameRunEmptyRow(rec: Record<string, unknown>, key: string, runId: string): boolean {
  const msg = msgOf(rec);
  if (!msg) {
    const kind = rec.type === "custom" ? rec.customType : rec.type;
    return (
      RUN_META.has(String(kind)) ||
      (rec.type === "custom_message" && rec.customType === "player-one.reply_time_context") ||
      (rec.type === "custom" &&
        rec.customType === "player-one:prompt-error" &&
        (rec.data as { runId?: unknown } | undefined)?.runId === runId)
    );
  }
  if (msg.idempotencyKey === key) {
    return false;
  }
  if (msg.role === "assistant") {
    const c = msg.content;
    const emptyBlock = (b: unknown) =>
      typeof b === "object" &&
      b !== null &&
      (b as { type?: unknown }).type === "text" &&
      !(b as { text?: unknown }).text;
    return isFailedAssistantMessage(msg) && (c === undefined || (Array.isArray(c) && c.every(emptyBlock)));
  }
  const sys = normalizeSystemEntryMeta(msg.playerOneSystem);
  const sameRun = (sys?.data as { runId?: unknown } | undefined)?.runId === runId;
  const t = sys?.type;
  return (
    msg.idempotencyKey === `${key}:team-chat-guidance` ||
    msg.idempotencyKey === `${runId}:provider-wait` ||
    t === "agent-turn-context" ||
    t === "pinned-files" ||
    (sameRun && (t === "model-fallback" || t === "account-failover" || t === "usage-notice"))
  );
}

/** Bounded tail-truncate of a refused turn's own rows; aborts untouched if anything else followed or the file changed. */
export function tryTailTruncateRefusedTurn(sessionFile: string, key: string, runId: string): boolean {
  if (!sessionFile || !key || !runId) {
    return false;
  }
  let fd: number | undefined;
  let truncated = false;
  try {
    fd = openTranscriptReadWriteSync(sessionFile);
    const stat = (p?: string) => (p ? fs.statSync(p, { bigint: true }) : fs.fstatSync(fd!, { bigint: true }));
    const opened = stat();
    const size = Number(opened.size);
    let cut = -1;
    for (let cap = 262_144; size > 0 && cut < 0 && cap <= 4_194_304; cap *= 2) {
      const len = Math.min(size, cap);
      const start = size - len;
      const buf = Buffer.allocUnsafe(len);
      for (let off = 0, n = 0; off < len; off += n) {
        if ((n = fs.readSync(fd, buf, off, len - off, start + off)) <= 0) {
          return false;
        }
      }
      if (buf[len - 1] !== 0x0a) {
        return false;
      }
      const floor = start === 0 ? 0 : buf.indexOf(0x0a) + 1 || len;
      const parse = (a: number, b: number) => JSON.parse(buf.toString("utf8", a, b)) as Record<string, unknown>;
      const prevOf = (ls: number) => (ls > floor ? Math.max(floor, buf.lastIndexOf(0x0a, ls - 2) + 1) : -1);
      for (let end = len - 1; end > floor; ) {
        const ls = Math.max(floor, buf.lastIndexOf(0x0a, end - 1) + 1);
        const rec = parse(ls, end);
        if (isSameRunEmptyRow(rec, key, runId)) {
          end = ls - 1;
          continue;
        }
        const msg = msgOf(rec);
        if (
          msg &&
          msg.role !== "assistant" &&
          (msg.idempotencyKey === key || (readClientMessageId(msg) === key && !isTypedSystemEntry(msg)))
        ) {
          let [cutStart, cutRec, bs] = [ls, rec, prevOf(ls)];
          let before = bs >= 0 ? parse(bs, ls - 1) : undefined;
          const isCtx = before?.type === "custom_message" && before.customType === INBOUND_CONTEXT_CUSTOM_TYPE;
          if (
            isCtx &&
            (before!.details as { source?: unknown } | undefined)?.source === "request_context" &&
            rec.parentId === before!.id
          ) {
            [cutStart, cutRec, bs] = [bs, before!, prevOf(bs)];
            before = bs >= 0 ? parse(bs, cutStart - 1) : undefined;
          }
          if (!before) {
            break;
          }
          const parent = cutRec.parentId;
          const parentOk =
            parent == null ? before.type === "session" : typeof parent === "string" && before.id === parent;
          if (buf[cutStart - 1] !== 0x0a || !parentOk) {
            return false;
          }
          cut = start + cutStart;
          break;
        }
        return false;
      }
      if (start === 0) {
        break;
      }
    }
    const sig = statKey(opened);
    if (cut <= 0 || statKey(stat()) !== sig || statKey(stat(sessionFile)) !== sig) {
      return false;
    }
    fs.ftruncateSync(fd, cut);
    truncated = true;
    invalidateSessionTranscriptMutation({ path: sessionFile, reason: "truncate" });
    return true;
  } catch {
    return truncated;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export async function reclaimRefused(file: string, sk: string, agent: string, key: string, run: string, why: string) {
  let cut = false;
  try {
    await enqueueCommandInLane(resolveSessionLane(sk), async () => {
      const lock = await acquireSessionWriteLock({ sessionFile: file });
      try {
        cut = queueHoldsInput(sk, key) && tryTailTruncateRefusedTurn(file, key, run);
      } finally {
        await lock.release().catch(() => undefined);
      }
      if (cut) {
        noteAgentRunRefusedBeforeWork(run, why, true);
        await refreshLastReply({ sessionKey: sk, agentId: agent, transcriptPath: file }).catch(() => undefined);
        publishSessionIndexUpdated(sk, { action: "rewind" });
      }
    });
  } catch {
    // Any lock/lane failure leaves the file untouched; once cut is true, return true.
  }
  return cut;
}

/** True when the turn failed because no model could serve it, for a reason that passes with time. */
export function isModelOutageFailure(error: unknown, shortWait?: boolean): boolean {
  return (
    error instanceof SessionInputTurnFailedError &&
    error.failoverReason !== undefined &&
    !(shortWait && error.failoverReason === "model_unavailable_on_account") &&
    OUTAGE_FAILOVER_REASONS.has(error.failoverReason)
  );
}

/**
 * When an input that failed in an outage tries again, or null when it is done trying. `attempts` counts this failure;
 * `ordinaryMaxAttempts` is what every other failure gets, which an outage never cuts short.
 */
export function outageRetryAt(params: {
  attempts: number;
  createdAt: number;
  now: number;
  ordinaryMaxAttempts: number;
  policy: OutageRetryPolicy;
}): number | null {
  const { attempts, createdAt, now, policy } = params;
  if (attempts >= policy.maxAttempts) {
    return null;
  }
  const windowEnd = createdAt + policy.windowMs;
  if (now >= windowEnd && attempts >= params.ordinaryMaxAttempts) {
    return null;
  }
  const next = now + Math.max(1, policy.delayMs(attempts, now - createdAt));
  // The last try lands on the window's end rather than past it.
  return now < windowEnd ? Math.min(next, windowEnd) : next;
}
