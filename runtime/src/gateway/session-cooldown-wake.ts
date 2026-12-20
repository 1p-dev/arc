import {
  deliverDurableWake,
  DURABLE_WAKE_MAX_AGE_MS,
  forgetDurableWake,
  forgetDurableWakes,
  listDurableWakes,
  registerDurableWake,
  registerDurableWakeHandler,
  type DurableWakeAction,
  type DurableWakeHandler,
  type DurableWakeInput,
  type DurableWakeRecord,
  type DurableWakeSend,
} from "../agents/durable-wake-ledger.js";
import { WAIT_ENDED_SYSTEM_ENTRY_TYPE } from "../agents/wait-wakes.js";
import { updateSessionStoreEntry } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { logWarn } from "../logger.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { noticeGatewaySessionEnd } from "./session-end-notices.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/**
 * Durable wake ledger producer (`session-cooldown-reset`) for embedded,
 * teammate, and subagent sessions paused in `status: "waiting"` when every
 * eligible account for their turn is cooling down with a known reset time
 * (T-1210).
 *
 * Mirrors `gateway/journal-wait-wake.ts`: records the wait in `wake-ledger.json`
 * under `cooldown-reset:<sessionKey>:<until>` and arms an in-process timer
 * (capped at 24 h per `setTimeout` chunk). Across a gateway restart,
 * `reloadDurableWakes` delivers immediately when `until` has passed or re-arms
 * the timer, re-checking that the session is still live, not halted/trashed,
 * and still waiting for the same `until` before waking it.
 */

export const SESSION_COOLDOWN_WAKE_KIND = "session-cooldown-reset" as const;

/** Small grace past `until` so cooldown expiry clocks never race by milliseconds. */
export const COOLDOWN_WAKE_GRACE_MS = 5_000;

/** Safe cap for a single Node `setTimeout` call (well below 2^31 - 1 ms). */
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

export type SessionCooldownWakePayload = {
  until: number;
  since: number;
  dueAtIso: string;
};

type ActiveCooldownTimer = {
  idempotencyKey: string;
  sessionKey: string;
  until: number;
  timer: ReturnType<typeof setTimeout>;
  resolveReload?: (wake: DurableWakeInput | undefined) => void;
};

type CooldownTimerState = {
  bySession: Map<string, ActiveCooldownTimer>;
};

function timerState(): CooldownTimerState {
  return resolveGlobalSingleton(
    Symbol.for("player-one.session-cooldown-wake-timers.v1"),
    (): CooldownTimerState => ({
      bySession: new Map(),
    }),
  );
}

export function sessionCooldownWakeKey(sessionKey: string, until: number): string {
  return `cooldown-reset:${sessionKey}:${Math.round(until)}`;
}

export type SessionCooldownWakeDeps = {
  now: () => number;
  graceMs?: number;
  readSession: (sessionKey: string) => { canonicalKey: string; entry?: SessionEntry };
  isSessionTrashed: (canonicalKey: string, sessionId: string) => boolean;
  send?: DurableWakeSend;
  notifyResumed?: (params: { sessionKey: string; until: number; row: SessionEntry }) => Promise<void>;
  resolveOrigin?: (params: { sessionKey: string }) => Promise<{ origin?: MessageOrigin; originRecorded: true }>;
};

function defaultDeps(): SessionCooldownWakeDeps {
  return {
    now: Date.now,
    graceMs: COOLDOWN_WAKE_GRACE_MS,
    readSession: (sessionKey) => {
      const loaded = loadSessionEntry(sessionKey);
      return { canonicalKey: loaded.canonicalKey, entry: loaded.entry ?? undefined };
    },
    isSessionTrashed: isChatGenerationTrashed,
    notifyResumed: async ({ sessionKey, until, row }) => {
      await noticeGatewaySessionEnd({
        sessionKey,
        outcome: "resumed",
        resumed: "reset",
        at: until,
        row,
      });
    },
    resolveOrigin: async ({ sessionKey }) => {
      const { runtimeNoticeOriginForSession } = await import("../agents/turn-origin.js");
      const resolved = runtimeNoticeOriginForSession({ sessionKey });
      return { ...(resolved.origin ? { origin: resolved.origin } : {}), originRecorded: true as const };
    },
  };
}

function readPayload(record: DurableWakeRecord): SessionCooldownWakePayload | null {
  const p = record.payload;
  if (typeof p.until !== "number" || !Number.isFinite(p.until) || p.until <= 0) {
    return null;
  }
  const since = typeof p.since === "number" && Number.isFinite(p.since) ? p.since : record.createdAt;
  const dueAtIso =
    typeof p.dueAtIso === "string" && p.dueAtIso.trim() ? p.dueAtIso.trim() : new Date(p.until).toISOString();
  return { until: p.until, since, dueAtIso };
}

function liveWaitingEntry(
  sessionKey: string,
  expectedUntil: number,
  deps: SessionCooldownWakeDeps,
): { canonicalKey: string; entry: SessionEntry } | null {
  try {
    const loaded = deps.readSession(sessionKey);
    const entry = loaded.entry;
    if (!entry) {
      return null;
    }
    if (typeof entry.haltedAt === "number") {
      return null;
    }
    if (entry.sessionId && deps.isSessionTrashed(loaded.canonicalKey, entry.sessionId)) {
      return null;
    }
    if (entry.waiting?.until !== expectedUntil) {
      return null;
    }
    return { canonicalKey: loaded.canonicalKey, entry };
  } catch {
    return null;
  }
}

async function buildCooldownWakeInput(
  sessionKey: string,
  payload: SessionCooldownWakePayload,
  deps: SessionCooldownWakeDeps,
): Promise<DurableWakeInput> {
  let origin: MessageOrigin | undefined;
  let originRecorded: true | undefined;
  if (deps.resolveOrigin) {
    try {
      const resolved = await deps.resolveOrigin({ sessionKey });
      origin = resolved.origin;
      originRecorded = resolved.originRecorded;
    } catch {
      // Fail-open provenance resolution; runtime wake still delivers.
    }
  }
  const text = [
    `The account cooldown you were waiting on has reset (${payload.dueAtIso}).`,
    "Carry on with the work that paused at the limit, and check your current task and git state before continuing. This notice comes from the runtime, not from a person.",
  ].join("\n");
  return {
    type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
    text,
    ...(origin ? { origin } : {}),
    rollupKey: "cooldown-reset",
    modelContextLimit: 1,
    data: {
      waitKind: "account-cooldown",
      until: payload.until,
      since: payload.since,
      dueAtIso: payload.dueAtIso,
      uiMessage: `Account cooldown reset (${payload.dueAtIso}); resuming`,
      ...(originRecorded ? { originRecorded } : {}),
    },
  };
}

function clearTrackedTimer(sessionKey: string, expectedKey?: string): ActiveCooldownTimer | undefined {
  const tracked = timerState().bySession.get(sessionKey);
  if (!tracked || (expectedKey && tracked.idempotencyKey !== expectedKey)) {
    return undefined;
  }
  clearTimeout(tracked.timer);
  timerState().bySession.delete(sessionKey);
  return tracked;
}

function armTimer(
  params: {
    sessionKey: string;
    idempotencyKey: string;
    payload: SessionCooldownWakePayload;
    onFire: () => void;
    resolveReload?: (wake: DurableWakeInput | undefined) => void;
  },
  deps: SessionCooldownWakeDeps,
): void {
  const graceMs = deps.graceMs ?? COOLDOWN_WAKE_GRACE_MS;
  const fireAt = params.payload.until + graceMs;
  const remaining = Math.max(0, fireAt - deps.now());
  const delay = Math.min(remaining, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    const active = timerState().bySession.get(params.sessionKey);
    if (!active || active.idempotencyKey !== params.idempotencyKey) {
      return;
    }
    if (deps.now() < fireAt) {
      armTimer(params, deps);
      return;
    }
    timerState().bySession.delete(params.sessionKey);
    params.onFire();
  }, delay);
  timer.unref?.();
  timerState().bySession.set(params.sessionKey, {
    idempotencyKey: params.idempotencyKey,
    sessionKey: params.sessionKey,
    until: params.payload.until,
    timer,
    ...(params.resolveReload ? { resolveReload: params.resolveReload } : {}),
  });
}

/**
 * Schedule a durable wake for a session paused in `status: "waiting"` until
 * `until`. Supersedes any older cooldown wait timer for the same session.
 */
export function scheduleSessionCooldownWake(
  params: {
    sessionKey: string;
    until: number;
    since: number;
  },
  deps: SessionCooldownWakeDeps = defaultDeps(),
): string | null {
  const trimmed = params.sessionKey.trim();
  if (!trimmed || !Number.isFinite(params.until) || params.until <= 0) {
    return null;
  }
  const previous = clearTrackedTimer(trimmed);
  if (previous) {
    forgetDurableWake(previous.idempotencyKey);
    previous.resolveReload?.(undefined);
  }
  const payload: SessionCooldownWakePayload = {
    until: params.until,
    since: params.since,
    dueAtIso: new Date(params.until).toISOString(),
  };
  const idempotencyKey = sessionCooldownWakeKey(trimmed, params.until);
  registerDurableWake({
    kind: SESSION_COOLDOWN_WAKE_KIND,
    idempotencyKey,
    sessionKey: trimmed,
    agentId: resolveAgentIdFromSessionKey(trimmed),
    payload,
  });
  armTimer(
    {
      sessionKey: trimmed,
      idempotencyKey,
      payload,
      onFire: () => {
        void (async () => {
          const live = liveWaitingEntry(trimmed, payload.until, deps);
          if (!live) {
            forgetDurableWake(idempotencyKey);
            return;
          }
          const wake = await buildCooldownWakeInput(live.canonicalKey, payload, deps);
          await deliverDurableWake({
            idempotencyKey,
            kind: SESSION_COOLDOWN_WAKE_KIND,
            wake,
            unrecordedSessionKey: live.canonicalKey,
            ...(deps.send ? { send: deps.send } : {}),
          });
          await deps.notifyResumed?.({
            sessionKey: live.canonicalKey,
            until: payload.until,
            row: live.entry,
          });
        })().catch((error) => {
          logWarn(
            `session cooldown wake failed for ${trimmed}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      },
    },
    deps,
  );
  return idempotencyKey;
}

/**
 * Cancel the session's cooldown-reset wake: its in-process timer, and every record of it in `wake-ledger.json`, armed
 * or not (one a boot has not reloaded yet has no timer). True when there was one to cancel.
 */
export function cancelSessionCooldownWake(sessionKey: string): boolean {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return false;
  }
  const tracked = clearTrackedTimer(trimmed);
  tracked?.resolveReload?.(undefined);
  const recorded = listDurableWakes()
    .filter((record) => record.kind === SESSION_COOLDOWN_WAKE_KIND && record.sessionKey === trimmed)
    .map((record) => record.idempotencyKey);
  const keys = [...new Set([...(tracked ? [tracked.idempotencyKey] : []), ...recorded])];
  forgetDurableWakes(keys);
  return keys.length > 0;
}

/**
 * What a halt's quiet removes for a session waiting for an account reset: its cooldown wake, as a wake id, so the halt
 * counts it as pending work and halts the session, and the reset never resumes it (#1211 review P1-1). None when it
 * had none.
 */
export function removeSessionCooldownWakeForHalt(sessionKey: string): string[] {
  return cancelSessionCooldownWake(sessionKey) ? [`cooldown-reset:${sessionKey.trim()}`] : [];
}

/**
 * Clear a session's cooldown wait without marking it killed (used when a model
 * switch to a routable model or Run now releases the parked wait). True when a
 * wake or waiting state was cleared.
 */
export async function clearSessionCooldownWait(sessionKey: string): Promise<boolean> {
  const cancelled = cancelSessionCooldownWake(sessionKey);
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.entry?.waiting && loaded.entry?.status !== "waiting") {
    return cancelled;
  }
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    update: async (entry) =>
      entry.waiting || entry.status === "waiting"
        ? {
            waiting: undefined,
            ...(entry.status === "waiting" ? { status: undefined } : {}),
          }
        : null,
  });
  return true;
}

/**
 * The operator's Stop on a session that waits for an account reset, with no run to stop: its wake is cancelled and
 * its row no longer waits, so the reset never resumes it (#1211 review P1-1). True when it was waiting.
 */
export async function endSessionCooldownWait(sessionKey: string): Promise<boolean> {
  const cancelled = cancelSessionCooldownWake(sessionKey);
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.entry?.waiting && loaded.entry?.status !== "waiting") {
    return cancelled;
  }
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    update: async (entry) =>
      entry.waiting || entry.status === "waiting" ? { waiting: undefined, status: "killed" } : null,
  });
  return true;
}

/** Build the `session-cooldown-reset` durable wake handler (injectable deps for tests). */
export function createSessionCooldownWakeHandler(deps: SessionCooldownWakeDeps = defaultDeps()): DurableWakeHandler {
  return {
    kind: SESSION_COOLDOWN_WAKE_KIND,
    describe: (record) => {
      const payload = readPayload(record);
      return payload
        ? `cooldown-reset ${record.sessionKey} until ${payload.dueAtIso}`
        : `${SESSION_COOLDOWN_WAKE_KIND} ${record.idempotencyKey}`;
    },
    expiresAt: (record) => {
      const payload = readPayload(record);
      return payload ? Math.max(record.createdAt, payload.until) + DURABLE_WAKE_MAX_AGE_MS : undefined;
    },
    ...(deps.send ? { send: deps.send } : {}),
    reload: async (record): Promise<DurableWakeAction> => {
      const payload = readPayload(record);
      if (!payload) {
        return { action: "drop" };
      }
      const live = liveWaitingEntry(record.sessionKey, payload.until, deps);
      if (!live) {
        return { action: "drop" };
      }
      const graceMs = deps.graceMs ?? COOLDOWN_WAKE_GRACE_MS;
      if (deps.now() >= payload.until + graceMs) {
        const wake = await buildCooldownWakeInput(live.canonicalKey, payload, deps);
        void deps
          .notifyResumed?.({
            sessionKey: live.canonicalKey,
            until: payload.until,
            row: live.entry,
          })
          .catch(() => undefined);
        return { action: "deliver", wake };
      }
      const finished = new Promise<DurableWakeInput | undefined>((resolve) => {
        const previous = clearTrackedTimer(live.canonicalKey);
        if (previous) {
          previous.resolveReload?.(undefined);
        }
        armTimer(
          {
            sessionKey: live.canonicalKey,
            idempotencyKey: record.idempotencyKey,
            payload,
            resolveReload: resolve,
            onFire: () => {
              void (async () => {
                const stillLive = liveWaitingEntry(live.canonicalKey, payload.until, deps);
                if (!stillLive) {
                  forgetDurableWake(record.idempotencyKey);
                  resolve(undefined);
                  return;
                }
                const wake = await buildCooldownWakeInput(stillLive.canonicalKey, payload, deps);
                void deps
                  .notifyResumed?.({
                    sessionKey: stillLive.canonicalKey,
                    until: payload.until,
                    row: stillLive.entry,
                  })
                  .catch(() => undefined);
                resolve(wake);
              })().catch(() => resolve(undefined));
            },
          },
          deps,
        );
      });
      return { action: "rearm", finished, preserveAttempts: true };
    },
  };
}

/** Wire the `session-cooldown-reset` producer into the durable wake ledger at gateway boot. */
export function registerSessionCooldownWakeHandler(deps?: SessionCooldownWakeDeps): void {
  registerDurableWakeHandler(createSessionCooldownWakeHandler(deps));
}

/** Test seam: clear all in-process cooldown timers between cases. */
export function resetSessionCooldownWakesForTests(): void {
  const state = timerState();
  for (const tracked of state.bySession.values()) {
    clearTimeout(tracked.timer);
    tracked.resolveReload?.(undefined);
  }
  state.bySession.clear();
}
