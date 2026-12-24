/**
 * Durable wake ledger: a wake that survives a gateway restart.
 *
 * A background command's exit used to reach its chat through one in-memory
 * callback on the process promise, so a restart lost it and the chat sat idle
 * until a human noticed (#742: 8 and 11 hour gaps). The registration now lands
 * on disk beside the other boot journals, and boot decides what to do with
 * each record.
 *
 * The ledger is deliberately NOT exec-specific. It owns reload, pacing, the
 * per-boot cap, attempts-before-work, parking, expiry and the off switch; a
 * producer owns what its records mean. A producer supplies:
 *
 *   - records, through `registerDurableWake`
 *   - a handler per `kind`, which knows how to re-arm a live subject and how to
 *     build the wake text from the payload
 *   - a `send`, which is where a producer's own rate limit lives
 *
 * Exec is the only producer wired today (`bash-tools.exec-wake.ts`).
 *
 * Storage is one JSON file under `resolveStateDir()`, written tmp-plus-rename
 * at mode 0600 and read fail-soft, exactly as `gateway/active-runs.ts` does.
 * Nothing here is load-bearing for the live path: a state directory that
 * cannot be written costs durability, never the wake itself.
 *
 * Dedupe across a restart is not this module's invention. Delivery receipts
 * are already on disk (`session_input_receipts`, keyed by session key plus
 * idempotency key, 90-day retention), so a reload wake carrying the SAME
 * idempotency key as the live wake cannot land twice.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { waitForBootWindowToClear } from "../infra/boot-window.js";
import { logInfo, logWarn } from "../logger.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { SystemEntryType, SystemSeverity } from "../sessions/system-entry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";

/** A record is acted on at most this many times, ever, across all boots. */
export const MAX_DURABLE_WAKE_ATTEMPTS = 3;
/**
 * How many records one boot may act on. A gateway that comes back to a
 * hundred finished commands must not open a hundred turns; the newest are the
 * ones a chat is still waiting on, and the rest are parked so they are visible
 * rather than silently dropped.
 */
export const MAX_DURABLE_WAKE_RELOAD_ACTIONS = 20;
/** Reload wakes go out one at a time, with this gap between them. */
export const DURABLE_WAKE_RELOAD_GAP_MS = 2_000;
/** A record nobody could act on in a week is stale, not pending. */
export const DURABLE_WAKE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** One in-process retry ladder for a transient delivery failure. */
export const DURABLE_WAKE_RETRY_BACKOFF_MS = [30_000, 120_000] as const;

const LEDGER_FILENAME = "wake-ledger.json";

export type DurableWakeState = "pending" | "parked";
export type DurableWakeParkedReason = "attempts" | "per-boot-cap";

export type DurableWakeRecord = {
  /** What kind of wake this is; picks the handler. `exec-exit` is the first. */
  kind: string;
  /** The delivery key, and the ledger's primary key. Same one the live path uses. */
  idempotencyKey: string;
  sessionKey: string;
  agentId: string;
  createdAt: number;
  attempts: number;
  state: DurableWakeState;
  /** Why this build parked the record. Absent on records written by older builds. */
  parkedReason?: DurableWakeParkedReason;
  /** True once a legacy row has been one-shot healed, so a crash-looping row cannot heal twice. */
  attemptsHealed?: true;
  /** Kind-specific JSON. Two keys are a ledger-wide convention, both optional:
   *  `label` (one short line for an operator surface) and `scopeKey` (the
   *  process tool's chat scope). A handler overrides both when registered. */
  payload: Record<string, unknown>;
};

/** What a handler hands back for the ledger to deliver. */
export type DurableWakeInput = {
  type: SystemEntryType;
  text: string;
  /** Origin of the turn that started the work this wake reports on (`sessions/message-origin.ts`). */
  origin?: MessageOrigin;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  /**
   * A shorter line for a producer that rolls held-back wakes into one summary.
   * The ledger never reads it; it is carried here so a producer's `send` has
   * the whole wake in one object.
   */
  summaryLine?: string;
};

/**
 * "delivered" retires the record. "deferred" leaves it pending and hands
 * ownership to the producer -- a producer whose rate limit held the wake back
 * must retire the record itself when its summary lands.
 */
export type DurableWakeSend = (params: {
  sessionKey: string;
  idempotencyKey: string;
  wake: DurableWakeInput;
}) => Promise<"delivered" | "deferred">;

export type DurableWakeAction =
  /** The subject already finished; deliver this now. */
  | { action: "deliver"; wake: DurableWakeInput }
  /**
   * The subject is still alive; `finished` resolves with the wake when it ends.
   * When `preserveAttempts` is true, the reload classification attempt is
   * released once `reload` returns cleanly so future scheduled waits survive
   * repeated clean restarts while crashing reloads still burn an attempt.
   */
  | { action: "rearm"; finished: Promise<DurableWakeInput | undefined>; preserveAttempts?: boolean }
  /** Nothing to say about this record any more. */
  | { action: "drop" };

export type DurableWakeHandler = {
  kind: string;
  /** False at reload time drops every record of this kind. */
  enabled?: () => boolean | Promise<boolean>;
  /** What to do with one record on boot. */
  reload: (record: DurableWakeRecord) => DurableWakeAction | Promise<DurableWakeAction>;
  /** Timestamp (ms) after which a record ages out on reload. Defaults to `record.createdAt + DURABLE_WAKE_MAX_AGE_MS`. */
  expiresAt?: (record: DurableWakeRecord) => number | undefined;
  /**
   * True when a legacy parked record (not parked by `parkedReason === "attempts"`)
   * or a legacy pending record already at `MAX_DURABLE_WAKE_ATTEMPTS` should be
   * one-shot healed (`state: "pending"`, `attempts: 0`, `attemptsHealed: true`)
   * before classification on boot — used to recover future scheduled waits
   * damaged by an older build's reload cap or re-arm counting.
   */
  canRecoverParked?: (record: DurableWakeRecord, now: number) => boolean;
  /** One short line for the park log and the process tool. */
  describe?: (record: DurableWakeRecord) => string;
  /** The process-tool scope this record belongs to. */
  scopeKey?: (record: DurableWakeRecord) => string | undefined;
  /** Where this kind's rate limit lives. Defaults to a plain delivery. */
  send?: DurableWakeSend;
};

export type DurableWakeReloadSummary = {
  found: number;
  expired: number;
  disabled: number;
  delivered: number;
  deferred: number;
  rearmed: number;
  dropped: number;
  parked: number;
  failed: number;
};

type LedgerState = {
  pathOverride?: string;
  handlers: Map<string, DurableWakeHandler>;
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  reloadScheduled: boolean;
};

/**
 * Resolved through a hoisted FUNCTION, not a module-level const.
 *
 * This module sits in an import cycle with the session-input delivery graph,
 * and a producer that registered its handler at module load reached a const
 * here before this module had finished evaluating: "Cannot access
 * 'ledgerState' before initialization", at import time, in six suites at once.
 * A function declaration is hoisted, so the first caller wins whatever the
 * evaluation order turns out to be. The state itself is a global singleton
 * because the plugin loader builds a second module graph.
 */
function ledgerState(): LedgerState {
  return resolveGlobalSingleton(
    Symbol.for("player-one.durable-wake-ledger.v1"),
    (): LedgerState => ({
      handlers: new Map(),
      retryTimers: new Map(),
      reloadScheduled: false,
    }),
  );
}

function ledgerPath(): string {
  return ledgerState().pathOverride ?? path.join(resolveStateDir(), LEDGER_FILENAME);
}

function isDurableWakeRecord(value: unknown): value is DurableWakeRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.kind === "string" &&
    r.kind.length > 0 &&
    typeof r.idempotencyKey === "string" &&
    r.idempotencyKey.length > 0 &&
    typeof r.sessionKey === "string" &&
    r.sessionKey.length > 0 &&
    typeof r.agentId === "string" &&
    typeof r.createdAt === "number" &&
    Number.isFinite(r.createdAt) &&
    typeof r.attempts === "number" &&
    Number.isInteger(r.attempts) &&
    r.attempts >= 0 &&
    (r.state === "pending" || r.state === "parked") &&
    Boolean(r.payload) &&
    typeof r.payload === "object" &&
    !Array.isArray(r.payload)
  );
}

function readRecords(): DurableWakeRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath(), "utf-8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isDurableWakeRecord) : [];
  } catch {
    // No ledger yet, or one this build cannot read. Either way there is
    // nothing to act on and boot must not fail for it.
    return [];
  }
}

function writeRecords(records: DurableWakeRecord[]): void {
  const target = ledgerPath();
  // Sibling temp plus rename, so a reader never sees a half-written document.
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(records), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Nothing was left behind, or it cannot be removed.
    }
    logWarn(`wake ledger: write failed (${records.length} record(s)): ${errorText(err)}`);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function handlerFor(record: DurableWakeRecord): DurableWakeHandler | undefined {
  return ledgerState().handlers.get(record.kind);
}

function payloadString(record: DurableWakeRecord, key: string): string | undefined {
  const value = record.payload[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** One short line naming the record, for an operator surface or a log. */
export function describeDurableWake(record: DurableWakeRecord): string {
  const described = handlerFor(record)?.describe?.(record);
  return described ?? payloadString(record, "label") ?? `${record.kind} ${record.idempotencyKey}`;
}

/** Which chat scope this record belongs to, for the process tool's filter. */
export function durableWakeScopeKey(record: DurableWakeRecord): string | undefined {
  const handler = handlerFor(record);
  if (handler?.scopeKey) {
    return handler.scopeKey(record);
  }
  return payloadString(record, "scopeKey") ?? record.sessionKey;
}

export function registerDurableWakeHandler(handler: DurableWakeHandler): void {
  ledgerState().handlers.set(handler.kind, handler);
}

/** Test seam. Handlers register at module load, so the reset below leaves them
 *  alone: a suite that clears one it did not install would silently disarm the
 *  next suite in the same worker. */
export function unregisterDurableWakeHandlerForTests(kind: string): void {
  ledgerState().handlers.delete(kind);
}

/**
 * Put a record on disk. Re-registering the same key is a no-op: the record
 * already carries its attempt count, and a second registration must not reset
 * it.
 */
export function registerDurableWake(input: {
  kind: string;
  idempotencyKey: string;
  sessionKey: string;
  agentId: string;
  payload: Record<string, unknown>;
  createdAt?: number;
}): DurableWakeRecord | undefined {
  const sessionKey = input.sessionKey.trim();
  if (!input.kind.trim() || !input.idempotencyKey.trim() || !sessionKey) {
    return undefined;
  }
  const records = readRecords();
  const existing = records.find((r) => r.idempotencyKey === input.idempotencyKey);
  if (existing) {
    return existing;
  }
  const record: DurableWakeRecord = {
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    sessionKey,
    agentId: input.agentId,
    createdAt: input.createdAt ?? Date.now(),
    attempts: 0,
    state: "pending",
    payload: input.payload,
  };
  records.push(record);
  writeRecords(records);
  return record;
}

/** Retire a record: its outcome reached the chat, or never will. */
export function forgetDurableWake(idempotencyKey: string): void {
  forgetDurableWakes([idempotencyKey]);
}

export function forgetDurableWakes(idempotencyKeys: string[]): void {
  if (idempotencyKeys.length === 0) {
    return;
  }
  const drop = new Set(idempotencyKeys);
  for (const key of drop) {
    clearRetryTimer(key);
  }
  const records = readRecords();
  const kept = records.filter((r) => !drop.has(r.idempotencyKey));
  if (kept.length !== records.length) {
    writeRecords(kept);
  }
}

export function getDurableWake(idempotencyKey: string): DurableWakeRecord | undefined {
  return readRecords().find((r) => r.idempotencyKey === idempotencyKey);
}

export function listDurableWakes(filter?: { scopeKey?: string }): DurableWakeRecord[] {
  const records = readRecords();
  const scopeKey = filter?.scopeKey?.trim();
  if (!scopeKey) {
    return records;
  }
  return records.filter((record) => durableWakeScopeKey(record) === scopeKey);
}

export type DurableWakeClaim = { ok: true; record: DurableWakeRecord } | { ok: false; reason: "missing" | "parked" };

/**
 * Consume one attempt, on disk, BEFORE the caller does anything with the
 * record. A crash half way through the work has already paid for it, so a
 * crash loop parks the record after three boots instead of replaying it for
 * ever. The retry cap is the only thing standing between a poisonous record
 * and an infinite wake loop, so it is charged first and asked about later.
 */
export function claimDurableWakeAttempt(idempotencyKey: string): DurableWakeClaim {
  const records = readRecords();
  const index = records.findIndex((r) => r.idempotencyKey === idempotencyKey);
  if (index < 0) {
    return { ok: false, reason: "missing" };
  }
  const record = records[index];
  if (record.state === "parked") {
    return { ok: false, reason: "parked" };
  }
  if (record.attempts + 1 > MAX_DURABLE_WAKE_ATTEMPTS) {
    const parked: DurableWakeRecord = { ...record, state: "parked", parkedReason: "attempts" };
    records[index] = parked;
    writeRecords(records);
    logParked(parked);
    return { ok: false, reason: "parked" };
  }
  const claimed: DurableWakeRecord = { ...record, attempts: record.attempts + 1 };
  records[index] = claimed;
  writeRecords(records);
  return { ok: true, record: claimed };
}

/**
 * Release a pre-classification attempt once `reload` returns cleanly without
 * delivering (e.g. re-arming a future scheduled wait or deferring an overflow
 * delivery to parking). Only decrements when `attempts` still matches the
 * claimed count so a concurrent retry or retirement is never clobbered.
 */
function releaseDurableWakeAttempt(idempotencyKey: string, expectedAttempts: number): void {
  const records = readRecords();
  const index = records.findIndex((r) => r.idempotencyKey === idempotencyKey);
  if (index < 0) {
    return;
  }
  const record = records[index];
  if (record.state !== "pending" || record.attempts !== expectedAttempts || record.attempts <= 0) {
    return;
  }
  records[index] = { ...record, attempts: record.attempts - 1 };
  writeRecords(records);
}

function logParked(record: DurableWakeRecord, note?: string): void {
  logWarn(
    `wake ledger: parked ${describeDurableWake(record)} for ${record.sessionKey} after ${record.attempts} attempt(s)` +
      `${note ? ` (${note})` : ""}; it will not wake that chat again`,
  );
}

/** Park records without acting on them. Used by the per-boot cap and retry exhaustion. */
function parkRecords(idempotencyKeys: string[], note: string, reason: DurableWakeParkedReason): number {
  if (idempotencyKeys.length === 0) {
    return 0;
  }
  const park = new Set(idempotencyKeys);
  const records = readRecords();
  let parked = 0;
  for (const [index, record] of records.entries()) {
    if (!park.has(record.idempotencyKey) || record.state === "parked") {
      continue;
    }
    records[index] = { ...record, state: "parked", parkedReason: reason };
    parked += 1;
  }
  if (parked > 0) {
    writeRecords(records);
    logWarn(`wake ledger: parked ${parked} record(s) (${note}); they will not wake their chats`);
  }
  return parked;
}

function clearRetryTimer(idempotencyKey: string): void {
  const timer = ledgerState().retryTimers.get(idempotencyKey);
  if (timer) {
    clearTimeout(timer);
    ledgerState().retryTimers.delete(idempotencyKey);
  }
}

export function isPermanentDeliveryError(err: unknown): boolean {
  // Matched by NAME as well as by instance: the plugin loader builds a second
  // module graph, so a class identity check alone can miss the same error.
  return err instanceof Error && err.name === "SessionInputTargetNotFoundError";
}

function defaultSend(handler?: DurableWakeHandler): DurableWakeSend {
  return (
    handler?.send ??
    (async ({ sessionKey, idempotencyKey, wake }) => {
      await deliverSystemSessionInput({
        sessionKey,
        idempotencyKey,
        steerMode: "interrupt",
        input: {
          kind: "system",
          type: wake.type,
          text: wake.text,
          ...(wake.origin ? { origin: wake.origin } : {}),
          severity: wake.severity ?? "info",
          ...(wake.rollupKey ? { rollupKey: wake.rollupKey } : {}),
          ...(wake.modelContextLimit !== undefined ? { modelContextLimit: wake.modelContextLimit } : {}),
          ...(wake.data ? { data: wake.data } : {}),
        },
      });
      return "delivered";
    })
  );
}

export type DurableWakeDeliveryOutcome =
  | "delivered"
  | "deferred"
  | "permanent"
  | "retrying"
  | "parked"
  | "missing"
  | "failed";

/**
 * Deliver a record's wake, charging an attempt first.
 *
 * `unrecordedSessionKey` is the fail-soft door: when the state directory could
 * not be written the record does not exist, and the LIVE wake must still go
 * out exactly as it did before this module existed. Durability is the thing
 * that degrades, never the wake.
 */
export async function deliverDurableWake(params: {
  idempotencyKey: string;
  wake: DurableWakeInput;
  kind?: string;
  send?: DurableWakeSend;
  unrecordedSessionKey?: string;
}): Promise<DurableWakeDeliveryOutcome> {
  const claim = claimDurableWakeAttempt(params.idempotencyKey);
  if (!claim.ok) {
    if (claim.reason === "missing" && params.unrecordedSessionKey?.trim()) {
      return await sendClaimedWake(
        {
          kind: params.kind ?? "unknown",
          idempotencyKey: params.idempotencyKey,
          sessionKey: params.unrecordedSessionKey.trim(),
          agentId: "",
          createdAt: Date.now(),
          attempts: 1,
          state: "pending",
          payload: {},
        },
        params.wake,
        params.send,
        { recorded: false },
      );
    }
    return claim.reason;
  }
  return await sendClaimedWake(claim.record, params.wake, params.send);
}

/**
 * The delivery half, for a caller that has already charged its attempt (the
 * boot reload charges one attempt for the whole reload act: classify, then
 * deliver).
 */
export async function sendClaimedDurableWake(
  record: DurableWakeRecord,
  wake: DurableWakeInput,
  send?: DurableWakeSend,
): Promise<DurableWakeDeliveryOutcome> {
  return await sendClaimedWake(record, wake, send);
}

async function sendClaimedWake(
  record: DurableWakeRecord,
  wake: DurableWakeInput,
  send?: DurableWakeSend,
  opts?: { recorded?: boolean },
): Promise<DurableWakeDeliveryOutcome> {
  const recorded = opts?.recorded !== false;
  const sendWake = send ?? defaultSend(ledgerState().handlers.get(record.kind));
  try {
    const result = await sendWake({
      sessionKey: record.sessionKey,
      idempotencyKey: record.idempotencyKey,
      wake,
    });
    if (result === "deferred") {
      // The producer's rate limit holds it. The record stays pending and the
      // producer retires it when its summary lands, so a restart in between
      // still reports the exit rather than losing it with the buffer.
      return "deferred";
    }
    if (recorded) {
      forgetDurableWake(record.idempotencyKey);
    }
    return "delivered";
  } catch (err) {
    if (isPermanentDeliveryError(err)) {
      // The target chat is gone. Nothing will ever make this deliverable, and
      // a retry would only log the same warning every thirty seconds (the
      // 2026-08-13 job-callback loop).
      if (recorded) {
        forgetDurableWake(record.idempotencyKey);
      }
      logInfo(
        `wake ledger: dropped ${describeDurableWake(record)} -- ${record.sessionKey} no longer exists (${errorText(err)})`,
      );
      return "permanent";
    }
    logWarn(`wake ledger: delivery failed for ${describeDurableWake(record)}: ${errorText(err)}`);
    if (!recorded) {
      return "failed";
    }
    return scheduleRetry(record, wake, sendWake) ? "retrying" : "failed";
  }
}

/** One in-process retry, on the backoff ladder, bounded by the attempt cap. */
function scheduleRetry(record: DurableWakeRecord, wake: DurableWakeInput, send: DurableWakeSend): boolean {
  const nextIndex = record.attempts - 1;
  const delayMs = DURABLE_WAKE_RETRY_BACKOFF_MS[nextIndex];
  if (delayMs === undefined || record.attempts >= MAX_DURABLE_WAKE_ATTEMPTS) {
    // The next claim would park it anyway; park it now so the operator sees
    // why, rather than after a wait that can never succeed.
    parkRecords([record.idempotencyKey], "retry budget exhausted", "attempts");
    return false;
  }
  clearRetryTimer(record.idempotencyKey);
  const timer = setTimeout(() => {
    ledgerState().retryTimers.delete(record.idempotencyKey);
    void deliverDurableWake({ idempotencyKey: record.idempotencyKey, wake, kind: record.kind, send });
  }, delayMs);
  timer.unref?.();
  ledgerState().retryTimers.set(record.idempotencyKey, timer);
  return true;
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Boot: decide what to do with everything the last process left behind.
 *
 * Order matters. Expiry first (a week-old record is not news), then the per-
 * kind off switch, then the per-boot cap, and only then the work -- so a
 * gateway that comes back to a backlog spends its attempts on the records it
 * is actually going to act on.
 */
export async function reloadDurableWakes(deps?: {
  now?: () => number;
  send?: DurableWakeSend;
  gapMs?: number;
  maxActions?: number;
}): Promise<DurableWakeReloadSummary> {
  const now = deps?.now?.() ?? Date.now();
  const gapMs = deps?.gapMs ?? DURABLE_WAKE_RELOAD_GAP_MS;
  const maxActions = deps?.maxActions ?? MAX_DURABLE_WAKE_RELOAD_ACTIONS;
  const summary: DurableWakeReloadSummary = {
    found: 0,
    expired: 0,
    disabled: 0,
    delivered: 0,
    deferred: 0,
    rearmed: 0,
    dropped: 0,
    parked: 0,
    failed: 0,
  };

  const all = readRecords();
  summary.found = all.length;
  if (all.length === 0) {
    return summary;
  }

  const fresh = all.filter((record) => {
    const handler = ledgerState().handlers.get(record.kind);
    let expiryMs: number | undefined;
    if (handler?.expiresAt) {
      try {
        expiryMs = handler.expiresAt(record);
      } catch {
        expiryMs = undefined;
      }
    }
    const effectiveExpiry =
      typeof expiryMs === "number" && Number.isFinite(expiryMs) ? expiryMs : record.createdAt + DURABLE_WAKE_MAX_AGE_MS;
    return now < effectiveExpiry;
  });
  summary.expired = all.length - fresh.length;

  // A kind whose feature is switched off drops its whole queue, parked records
  // included: the operator has said this platform does not wake chats on exit.
  const kept: DurableWakeRecord[] = [];
  let recoveredParked = 0;
  for (const record of fresh) {
    const handler = ledgerState().handlers.get(record.kind);
    const enabled = handler?.enabled ? await safeEnabled(handler) : true;
    if (!enabled) {
      summary.disabled += 1;
      continue;
    }
    const eligibleForLegacyHeal =
      !record.attemptsHealed &&
      ((record.state === "parked" && (record.parkedReason === undefined || record.parkedReason === "per-boot-cap")) ||
        (record.state === "pending" && record.attempts >= MAX_DURABLE_WAKE_ATTEMPTS));
    if (eligibleForLegacyHeal && handler?.canRecoverParked) {
      let recover = false;
      try {
        recover = handler.canRecoverParked(record, now);
      } catch {
        recover = false;
      }
      if (recover) {
        const { parkedReason: _ignored, ...rest } = record;
        kept.push({ ...rest, state: "pending", attempts: 0, attemptsHealed: true });
        recoveredParked += 1;
        continue;
      }
    }
    kept.push(record);
  }
  if (kept.length !== all.length || recoveredParked > 0) {
    writeRecords(kept);
  }
  if (summary.expired > 0) {
    logInfo(`wake ledger: dropped ${summary.expired} record(s) older than 7 days`);
  }
  if (summary.disabled > 0) {
    logInfo(`wake ledger: dropped ${summary.disabled} record(s); exit notification is switched off`);
  }
  if (recoveredParked > 0) {
    logInfo(`wake ledger: recovered ${recoveredParked} parked record(s)`);
  }

  const actionable = kept
    .filter((record) => record.state === "pending" && ledgerState().handlers.has(record.kind))
    // Most recent first: the newest exit is the one a chat is still waiting on.
    .toSorted((a, b) => b.createdAt - a.createdAt);

  // Per-boot cap applies only to immediate deliveries (turns opened on boot).
  // Dropping closed waits and re-arming future timers open zero turns at boot
  // and must never crowd out or park other pending waits.
  const overflowDeliveries: string[] = [];
  let wakesSent = 0;
  for (const record of actionable) {
    const handler = ledgerState().handlers.get(record.kind);
    if (!handler) {
      continue;
    }
    // Rule a, on the reload act itself: the attempt is charged before the pid
    // is even looked at, so a crash during classification costs an attempt.
    const claim = claimDurableWakeAttempt(record.idempotencyKey);
    if (!claim.ok) {
      summary.parked += claim.reason === "parked" ? 1 : 0;
      continue;
    }
    let action: DurableWakeAction;
    try {
      action = await handler.reload(claim.record);
    } catch (err) {
      summary.failed += 1;
      logWarn(`wake ledger: reload of ${describeDurableWake(claim.record)} failed: ${errorText(err)}`);
      continue;
    }
    if (action.action === "drop") {
      forgetDurableWake(claim.record.idempotencyKey);
      summary.dropped += 1;
      continue;
    }
    if (action.action === "rearm") {
      if (action.preserveAttempts) {
        releaseDurableWakeAttempt(claim.record.idempotencyKey, claim.record.attempts);
      }
      summary.rearmed += 1;
      const rearmSend = deps?.send ?? handler.send;
      void action.finished
        .then(async (wake) => {
          if (!wake) {
            return;
          }
          await deliverDurableWake({
            idempotencyKey: claim.record.idempotencyKey,
            kind: claim.record.kind,
            wake,
            send: rearmSend,
          });
        })
        .catch((err) => logWarn(`wake ledger: re-armed wake failed: ${errorText(err)}`));
      continue;
    }
    if (wakesSent >= maxActions) {
      releaseDurableWakeAttempt(claim.record.idempotencyKey, claim.record.attempts);
      overflowDeliveries.push(claim.record.idempotencyKey);
      continue;
    }
    if (wakesSent > 0 && gapMs > 0) {
      // One at a time, with a gap: twenty interrupts in one tick is a flood
      // whatever the per-chat budget says.
      await sleepUnref(gapMs);
    }
    wakesSent += 1;
    const outcome = await sendClaimedWake(claim.record, action.wake, deps?.send ?? handler.send);
    if (outcome === "delivered") {
      summary.delivered += 1;
    } else if (outcome === "deferred") {
      summary.deferred += 1;
    } else if (outcome === "parked") {
      summary.parked += 1;
    } else if (outcome !== "permanent") {
      summary.failed += 1;
    }
  }
  summary.parked += parkRecords(overflowDeliveries, `over the per-boot cap of ${maxActions}`, "per-boot-cap");

  return summary;
}

async function safeEnabled(handler: DurableWakeHandler): Promise<boolean> {
  try {
    return (await handler.enabled?.()) !== false;
  } catch (err) {
    // A config read that throws must not drop a queue. Fail towards waking.
    logWarn(`wake ledger: ${handler.kind} enablement check failed, keeping the queue: ${errorText(err)}`);
    return true;
  }
}

/**
 * Schedule the reload for after boot.
 *
 * `waitForBootWindowToClear` waits on the flag `gateway-warmup.ts` sets when it
 * writes the readiness marker, then on a quiet event loop, both capped. A wake
 * opens a turn, so it must not race the boot it would compete with.
 */
export function scheduleDurableWakeReload(deps?: {
  send?: DurableWakeSend;
  waitForBootWindow?: () => Promise<unknown>;
  onDone?: (summary: DurableWakeReloadSummary) => void;
}): void {
  if (ledgerState().reloadScheduled) {
    return;
  }
  ledgerState().reloadScheduled = true;
  const wait = deps?.waitForBootWindow ?? (() => waitForBootWindowToClear());
  void (async () => {
    try {
      await wait();
      const summary = await reloadDurableWakes({ send: deps?.send });
      if (summary.found > 0) {
        logInfo(
          `wake ledger reload: found=${summary.found} delivered=${summary.delivered} rearmed=${summary.rearmed} ` +
            `deferred=${summary.deferred} dropped=${summary.dropped} expired=${summary.expired} ` +
            `disabled=${summary.disabled} parked=${summary.parked} failed=${summary.failed}`,
        );
      }
      deps?.onDone?.(summary);
    } catch (err) {
      logWarn(`wake ledger reload failed: ${errorText(err)}`);
    }
  })();
}

/** The ledger file is process-global; a suite must be able to redirect it. */
export function setDurableWakeLedgerPathForTests(ledgerFilePath: string | null): void {
  ledgerState().pathOverride = ledgerFilePath ?? undefined;
}

export function resetDurableWakeLedgerForTests(): void {
  for (const timer of ledgerState().retryTimers.values()) {
    clearTimeout(timer);
  }
  ledgerState().retryTimers.clear();
  ledgerState().reloadScheduled = false;
  ledgerState().pathOverride = undefined;
}

/** Test seam: the reload guard is process-global and one suite drives it twice. */
export function clearDurableWakeReloadScheduledForTests(): void {
  ledgerState().reloadScheduled = false;
}
