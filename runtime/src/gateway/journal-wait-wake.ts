import {
  deliverDurableWake,
  DURABLE_WAKE_MAX_AGE_MS,
  forgetDurableWake,
  registerDurableWake,
  registerDurableWakeHandler,
  type DurableWakeAction,
  type DurableWakeHandler,
  type DurableWakeInput,
  type DurableWakeRecord,
  type DurableWakeSend,
} from "../agents/durable-wake-ledger.js";
import {
  buildTimeWaitWakeSummary,
  buildWaitEndedLedgerInput,
  JOURNAL_WAIT_WAKE_KIND,
  waitEndedIdempotencyKey,
} from "../agents/wait-wakes.js";
import { getJournalDb } from "../journal/database.js";
import { readOpenWaitByEntryId, type OpenWaitSubscriber } from "../journal/wait-subscribers.js";
import { logWarn } from "../logger.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isMessageOrigin, type MessageOrigin } from "../sessions/message-origin.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { journalWaitTaskKey, journalWaitTimerState, type ActiveTimeWaitTimer } from "./journal-wait-timer-state.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/**
 * Durable wake ledger producer (`journal-wait`) for `waitsOn: { kind: "time" }`
 * journal entries (arc-arc arc-000000000000/plans/open-work-surfaces/plan.md, S3).
 *
 * When a session writes a `time` wait, we record it in `wake-ledger.json` under
 * `wait-ended:<entryId>` and arm an in-process timer. If the task is closed or
 * superseded before the time arrives, the timer is cancelled and the record is
 * forgotten. Across a gateway restart, `reloadDurableWakes` either delivers the
 * wake immediately (if the time already passed) or re-arms the timer, checking
 * `readOpenWaitByEntryId` again right before waking so a closed wait never fires.
 *
 * A `time` wait whose deadline falls while the waiting session is halted is
 * intentionally dropped rather than deferred for resume: a halt (`manager-stop`)
 * tells the session to stop all work until its manager explicitly resumes it
 * with new direction, so a stale pre-halt timer must not wake it unasked
 * (review-754.md, P3-2).
 */

/** Safe cap for a single Node `setTimeout` call (well below 2^31 - 1 ms). */
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

export type JournalTimeWaitPayload = {
  entryId: number;
  taskId: string;
  project: string | null;
  dueAtMs: number;
  dueAtIso: string;
  headline?: string;
  label?: string;
  origin?: MessageOrigin;
  originRecorded?: true;
};

export type JournalWaitWakeDeps = {
  now: () => number;
  readOpenWait: (entryId: number) => OpenWaitSubscriber | null;
  isSessionLive: (sessionKey: string) => boolean;
  send?: DurableWakeSend;
  /** Narrows the persisted wait origin against the waiting session's immutable ceiling at fire/reload time. */
  resolveOrigin?: (params: {
    sessionKey: string;
    origin?: MessageOrigin;
    originRecorded?: boolean;
  }) => Promise<{ origin?: MessageOrigin; originRecorded: true }>;
};

const timerState = journalWaitTimerState;
const taskKeyOf = journalWaitTaskKey;

function defaultIsSessionLive(sessionKey: string): boolean {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const entry = loaded.entry;
    if (!entry) {
      return false;
    }
    if (typeof entry.haltedAt === "number") {
      return false;
    }
    if (entry.sessionId && isChatGenerationTrashed(loaded.canonicalKey, entry.sessionId)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function defaultJournalWaitWakeDeps(): JournalWaitWakeDeps {
  return {
    now: Date.now,
    readOpenWait: (entryId) => {
      try {
        return readOpenWaitByEntryId(getJournalDb(), entryId);
      } catch {
        return null;
      }
    },
    isSessionLive: defaultIsSessionLive,
    resolveOrigin: async ({ sessionKey, origin, originRecorded }) => {
      const { narrowNoticeOriginForSession, runtimeNoticeOriginForSession } = await import("../agents/turn-origin.js");
      const resolved = originRecorded
        ? narrowNoticeOriginForSession({ sessionKey, ...(origin ? { origin } : {}) })
        : runtimeNoticeOriginForSession({ sessionKey });
      return { ...(resolved.origin ? { origin: resolved.origin } : {}), originRecorded: true as const };
    },
  };
}

function readJournalTimeWaitPayload(record: DurableWakeRecord): JournalTimeWaitPayload | null {
  const raw = record.payload;
  const entryId = raw.entryId;
  const taskId = raw.taskId;
  const project = raw.project;
  const dueAtMs = raw.dueAtMs;
  const dueAtIso = raw.dueAtIso;
  if (
    typeof entryId !== "number" ||
    !Number.isSafeInteger(entryId) ||
    entryId <= 0 ||
    typeof taskId !== "string" ||
    !taskId.trim() ||
    (project !== null && project !== undefined && typeof project !== "string") ||
    typeof dueAtMs !== "number" ||
    !Number.isFinite(dueAtMs) ||
    typeof dueAtIso !== "string" ||
    !dueAtIso.trim()
  ) {
    return null;
  }
  return {
    entryId,
    taskId,
    project: project ?? null,
    dueAtMs,
    dueAtIso,
    ...(typeof raw.headline === "string" && raw.headline.trim() ? { headline: raw.headline } : {}),
    ...(typeof raw.label === "string" && raw.label.trim() ? { label: raw.label } : {}),
    ...(isMessageOrigin(raw.origin) ? { origin: raw.origin } : {}),
    ...(raw.originRecorded === true ? { originRecorded: true as const } : {}),
  };
}

function removeTrackedTimer(idempotencyKey: string): ActiveTimeWaitTimer | undefined {
  const state = timerState();
  const existing = state.byKey.get(idempotencyKey);
  if (!existing) {
    return undefined;
  }
  state.byKey.delete(idempotencyKey);
  const taskSet = state.byTask.get(existing.taskKey);
  if (taskSet) {
    taskSet.delete(idempotencyKey);
    if (taskSet.size === 0) {
      state.byTask.delete(existing.taskKey);
    }
  }
  return existing;
}

function trackTimer(entry: ActiveTimeWaitTimer): void {
  const previous = removeTrackedTimer(entry.idempotencyKey);
  if (previous) {
    clearTimeout(previous.timer);
    previous.resolveReload?.(undefined);
  }
  const state = timerState();
  state.byKey.set(entry.idempotencyKey, entry);
  let taskSet = state.byTask.get(entry.taskKey);
  if (!taskSet) {
    taskSet = new Set();
    state.byTask.set(entry.taskKey, taskSet);
  }
  taskSet.add(entry.idempotencyKey);
}

async function buildTimeWake(
  wait: OpenWaitSubscriber,
  dueAtIso: string,
  dueAtMs: number,
  restartRecovered: boolean,
  originParams: { origin?: MessageOrigin; originRecorded?: true },
  deps: JournalWaitWakeDeps,
): Promise<DurableWakeInput> {
  let originStamp: { origin?: MessageOrigin; originRecorded?: true } = originParams;
  if (deps.resolveOrigin) {
    try {
      originStamp = await deps.resolveOrigin({
        sessionKey: wait.sessionKey,
        origin: originParams.origin,
        originRecorded: originParams.originRecorded,
      });
    } catch {
      originStamp = { originRecorded: true };
    }
  }
  const base = buildWaitEndedLedgerInput({
    wait,
    summary: buildTimeWaitWakeSummary({ dueAtIso }),
    data: {
      dueAt: dueAtIso,
      dueAtMs,
      ...(restartRecovered ? { restartRecovered: true } : {}),
      ...(originStamp.originRecorded ? { originRecorded: true } : {}),
    },
  });
  return {
    ...base,
    ...(originStamp.origin ? { origin: originStamp.origin } : {}),
  };
}

function armLiveTimer(
  params: {
    idempotencyKey: string;
    entryId: number;
    taskKey: string;
    dueAtMs: number;
    dueAtIso: string;
    sessionKey: string;
    origin?: MessageOrigin;
    originRecorded?: true;
  },
  deps: JournalWaitWakeDeps,
): void {
  const remainingMs = Math.max(0, params.dueAtMs - deps.now());
  const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    removeTrackedTimer(params.idempotencyKey);
    if (deps.now() < params.dueAtMs) {
      armLiveTimer(params, deps);
      return;
    }
    void fireLiveTimeWait(params, deps);
  }, delayMs);
  timer.unref?.();
  trackTimer({
    idempotencyKey: params.idempotencyKey,
    entryId: params.entryId,
    taskKey: params.taskKey,
    timer,
  });
}

async function fireLiveTimeWait(
  params: {
    idempotencyKey: string;
    entryId: number;
    dueAtMs: number;
    dueAtIso: string;
    sessionKey: string;
    origin?: MessageOrigin;
    originRecorded?: true;
  },
  deps: JournalWaitWakeDeps,
): Promise<void> {
  try {
    const openWait = deps.readOpenWait(params.entryId);
    if (!openWait || !deps.isSessionLive(openWait.sessionKey)) {
      forgetDurableWake(params.idempotencyKey);
      return;
    }
    const wake = await buildTimeWake(
      openWait,
      params.dueAtIso,
      params.dueAtMs,
      false,
      { origin: params.origin, originRecorded: params.originRecorded },
      deps,
    );
    await deliverDurableWake({
      idempotencyKey: params.idempotencyKey,
      kind: JOURNAL_WAIT_WAKE_KIND,
      wake,
      send: deps.send,
      unrecordedSessionKey: openWait.sessionKey,
    });
  } catch (error) {
    logWarn(
      `journal-wait timer fire failed for entry ${params.entryId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function armReloadedTimer(
  record: DurableWakeRecord,
  payload: JournalTimeWaitPayload,
  deps: JournalWaitWakeDeps,
): Promise<DurableWakeInput | undefined> {
  return new Promise((resolve) => {
    const taskKey = taskKeyOf(payload.taskId, payload.project);
    const scheduleStep = (): void => {
      const remainingMs = Math.max(0, payload.dueAtMs - deps.now());
      const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
      const timer = setTimeout(() => {
        removeTrackedTimer(record.idempotencyKey);
        if (deps.now() < payload.dueAtMs) {
          scheduleStep();
          return;
        }
        const stillOpen = deps.readOpenWait(payload.entryId);
        if (!stillOpen || !deps.isSessionLive(stillOpen.sessionKey)) {
          forgetDurableWake(record.idempotencyKey);
          resolve(undefined);
          return;
        }
        void buildTimeWake(
          stillOpen,
          payload.dueAtIso,
          payload.dueAtMs,
          true,
          { origin: payload.origin, originRecorded: payload.originRecorded },
          deps,
        ).then(resolve, () => resolve(undefined));
      }, delayMs);
      timer.unref?.();
      trackTimer({
        idempotencyKey: record.idempotencyKey,
        entryId: payload.entryId,
        taskKey,
        timer,
        resolveReload: resolve,
      });
    };
    scheduleStep();
  });
}

/**
 * Persist a `time` wait in the durable wake ledger and arm its in-process timer.
 * Fail-soft: even if the ledger file cannot be written, the live timer still
 * wakes the session through `deliverDurableWake`'s `unrecordedSessionKey` door.
 */
export function scheduleJournalTimeWait(
  params: {
    entryId: number;
    sessionKey: string;
    taskId: string;
    project: string | null;
    at: number;
    dueAtIso: string;
    headline?: string | null;
    origin?: MessageOrigin;
    originRecorded?: true;
  },
  deps: JournalWaitWakeDeps = defaultJournalWaitWakeDeps(),
): void {
  const dueAtMs = Date.parse(params.dueAtIso);
  if (!Number.isFinite(dueAtMs)) {
    return;
  }
  const idempotencyKey = waitEndedIdempotencyKey(params.entryId);
  const payload: JournalTimeWaitPayload = {
    entryId: params.entryId,
    taskId: params.taskId,
    project: params.project,
    dueAtMs,
    dueAtIso: params.dueAtIso,
    ...(params.headline ? { headline: params.headline } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.originRecorded ? { originRecorded: true as const } : {}),
    label: `wait ${params.taskId} until ${params.dueAtIso}`,
  };
  registerDurableWake({
    kind: JOURNAL_WAIT_WAKE_KIND,
    idempotencyKey,
    sessionKey: params.sessionKey,
    agentId: resolveAgentIdFromSessionKey(params.sessionKey),
    createdAt: params.at,
    payload: payload as unknown as Record<string, unknown>,
  });
  armLiveTimer(
    {
      idempotencyKey,
      entryId: params.entryId,
      taskKey: taskKeyOf(params.taskId, params.project),
      dueAtMs,
      dueAtIso: params.dueAtIso,
      sessionKey: params.sessionKey,
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.originRecorded ? { originRecorded: true as const } : {}),
    },
    deps,
  );
}

/**
 * Cancel any active in-process `time` wait timers superseded by a newer entry
 * on `(taskId, project)` and remove their records from `wake-ledger.json`.
 * O(1) map lookup with zero disk I/O when no timer is active for that task.
 */
export function cancelSupersededJournalTimeWaits(params: {
  taskId: string;
  project: string | null;
  newerEntryId: number;
}): number {
  const taskKey = taskKeyOf(params.taskId, params.project);
  const keys = timerState().byTask.get(taskKey);
  if (!keys || keys.size === 0) {
    return 0;
  }
  const superseded: ActiveTimeWaitTimer[] = [];
  for (const key of keys) {
    const tracked = timerState().byKey.get(key);
    if (tracked && tracked.entryId < params.newerEntryId) {
      superseded.push(tracked);
    }
  }
  for (const tracked of superseded) {
    removeTrackedTimer(tracked.idempotencyKey);
    clearTimeout(tracked.timer);
    forgetDurableWake(tracked.idempotencyKey);
    tracked.resolveReload?.(undefined);
  }
  return superseded.length;
}

/** Build the `journal-wait` durable wake handler (with injectable deps for tests). */
export function createJournalWaitWakeHandler(
  deps: JournalWaitWakeDeps = defaultJournalWaitWakeDeps(),
): DurableWakeHandler {
  return {
    kind: JOURNAL_WAIT_WAKE_KIND,
    describe: (record) => {
      const payload = readJournalTimeWaitPayload(record);
      return payload
        ? `journal-wait ${payload.taskId} until ${payload.dueAtIso}`
        : `${JOURNAL_WAIT_WAKE_KIND} ${record.idempotencyKey}`;
    },
    expiresAt: (record) => {
      const payload = readJournalTimeWaitPayload(record);
      return payload ? Math.max(record.createdAt, payload.dueAtMs) + DURABLE_WAKE_MAX_AGE_MS : undefined;
    },
    canRecoverParked: (record, now) => {
      const payload = readJournalTimeWaitPayload(record);
      if (!payload || payload.dueAtMs <= now) {
        return false;
      }
      const openWait = deps.readOpenWait(payload.entryId);
      return Boolean(openWait && deps.isSessionLive(openWait.sessionKey));
    },
    ...(deps.send ? { send: deps.send } : {}),
    reload: async (record): Promise<DurableWakeAction> => {
      const payload = readJournalTimeWaitPayload(record);
      if (!payload) {
        return { action: "drop" };
      }
      const openWait = deps.readOpenWait(payload.entryId);
      if (!openWait || !deps.isSessionLive(openWait.sessionKey)) {
        return { action: "drop" };
      }
      if (deps.now() >= payload.dueAtMs) {
        return {
          action: "deliver",
          wake: await buildTimeWake(
            openWait,
            payload.dueAtIso,
            payload.dueAtMs,
            true,
            { origin: payload.origin, originRecorded: payload.originRecorded },
            deps,
          ),
        };
      }
      return {
        action: "rearm",
        finished: armReloadedTimer(record, payload, deps),
        preserveAttempts: true,
      };
    },
  };
}

/** Wire the `journal-wait` producer into the durable wake ledger at gateway boot. */
export function registerJournalWaitWakeHandler(deps?: JournalWaitWakeDeps): void {
  registerDurableWakeHandler(createJournalWaitWakeHandler(deps));
}

/** Test seam: clear all in-process `journal-wait` timers between cases. */
export function resetJournalWaitTimersForTests(): void {
  const state = timerState();
  for (const tracked of state.byKey.values()) {
    clearTimeout(tracked.timer);
    tracked.resolveReload?.(undefined);
  }
  state.byKey.clear();
  state.byTask.clear();
}
