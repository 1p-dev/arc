/**
 * Background-exec exit wakes: how many, and what happens to one across a restart.
 *
 * Two things live here because they are the same decision seen twice. Pacing
 * (six wakes per chat per rolling hour, the rest as one summary) decides
 * whether an exit gets its own turn. Durability decides whether the exit
 * reaches the chat at all when the gateway restarts between the command's
 * start and its end -- which, before the ledger, it did not: the registration
 * was one closure on the process promise and a restart lost it silently
 * (#742, chats idle for 8 and 11 hours).
 *
 * The durable half is the generic `durable-wake-ledger`; this module is its
 * first and, today, only producer. Everything exec-specific is here: what the
 * record carries, how a pid is proved to be the same process after a restart,
 * and what the wake says when it cannot be.
 *
 * What this module deliberately does NOT do is persist output. A background
 * command's output lives in the in-memory process registry and dies with the
 * process; a restart-recovered wake says so in as many words rather than
 * implying the output was lost by accident.
 */

import { loadConfig } from "../config/config.js";
import { logWarn } from "../logger.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isMessageOrigin, moreOutsideOrigin, type MessageOrigin } from "../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getProcessStartTime, isPidAlive } from "../shared/pid-alive.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  DURABLE_WAKE_MAX_AGE_MS,
  type DurableWakeAction,
  type DurableWakeHandler,
  type DurableWakeInput,
  type DurableWakeRecord,
  type DurableWakeSend,
  forgetDurableWake,
  forgetDurableWakes,
  getDurableWake,
  listDurableWakes,
  registerDurableWake,
  registerDurableWakeHandler,
} from "./durable-wake-ledger.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";

/** The ledger kind this producer owns. */
export const EXEC_WAKE_KIND = "exec-exit";

/** The command is a label here, not a script: 200 characters is plenty. */
const EXEC_WAKE_COMMAND_CHARS = 200;
const EXEC_WAKE_LABEL_CHARS = 80;
/**
 * How often a re-armed pid is checked. The process is no longer this
 * gateway's child -- it was reparented when the old one died -- so there is no
 * exit to wait on and polling is the only honest answer.
 */
const EXEC_WAKE_PID_POLL_MS = 5_000;

/**
 * At most this many background-exec wakes per chat per rolling hour.
 *
 * A wake starts a turn, and a turn can start another background command, so an
 * unbounded wake rate feeds itself: a batch that fans out to a hundred
 * commands would wake the chat a hundred times, and each of those turns could
 * start more. Six is enough for ordinary staged work and small enough that a
 * runaway fan-out arrives as one summary instead of a flood. A command started
 * BY a wake turn counts against the same budget, because the budget is per
 * chat and every delivery is counted where it lands.
 */
const MAX_EXEC_WAKES_PER_SESSION_PER_HOUR = 6;
const EXEC_WAKE_WINDOW_MS = 60 * 60_000;
/** Deferred exits are described in one line each, and the summary is bounded. */
const EXEC_WAKE_SUMMARY_MAX_ENTRIES = 12;

/** Appended to every background completion so it is not mistaken for an auto-message. */
export const EXEC_COMPLETION_OWN_WORK_NOTE =
  "Your own command, not an auto-message: finish what it was started for and deliver anything that turn still owes (a scheduled callback's report, an answer someone is waiting for). NO_REPLY only when nothing is owed.";

/** The one delivery key for a background exit, live path and reload alike. */
export function execWakeIdempotencyKey(processId: string): string {
  return `exec-completion:${processId}`;
}

export type ExecWakePayload = {
  processId: string;
  pid?: number;
  /**
   * /proc field 22 for `pid`, when it was readable at registration. When it was
   * not, this is the registration timestamp instead and `pidStartTimeSource`
   * says so -- a number that cannot prove identity must never be mistaken for
   * one that can.
   */
  pidStartTime?: number;
  pidStartTimeSource: "proc" | "registration";
  pidStartTimeNote?: string;
  command: string;
  startedAt: number;
  notifyOnExit: boolean;
  origin?: MessageOrigin;
  scopeKey?: string;
  label?: string;
};

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function readExecWakePayload(record: DurableWakeRecord): ExecWakePayload | undefined {
  const payload = record.payload as Partial<ExecWakePayload>;
  if (typeof payload.processId !== "string" || !payload.processId) {
    return undefined;
  }
  return {
    processId: payload.processId,
    pid: typeof payload.pid === "number" && Number.isInteger(payload.pid) ? payload.pid : undefined,
    pidStartTime: typeof payload.pidStartTime === "number" ? payload.pidStartTime : undefined,
    pidStartTimeSource: payload.pidStartTimeSource === "proc" ? "proc" : "registration",
    command: typeof payload.command === "string" ? payload.command : "",
    startedAt: typeof payload.startedAt === "number" ? payload.startedAt : record.createdAt,
    notifyOnExit: payload.notifyOnExit !== false,
    origin: isMessageOrigin(payload.origin) ? payload.origin : undefined,
    scopeKey: typeof payload.scopeKey === "string" ? payload.scopeKey : undefined,
  };
}

/**
 * Put a background command's exit on disk, so a restart does not lose it.
 *
 * Fail-soft by construction: a state directory that cannot be written costs
 * durability and nothing else, and the in-memory callback still fires.
 */
export function registerExecExitWake(session: ProcessSession): void {
  const sessionKey = session.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }
  const registeredAt = Date.now();
  const pid = typeof session.pid === "number" ? session.pid : undefined;
  const procStartTime = pid === undefined ? null : getProcessStartTime(pid);
  const payload: ExecWakePayload = {
    processId: session.id,
    ...(pid === undefined ? {} : { pid }),
    pidStartTime: procStartTime ?? registeredAt,
    pidStartTimeSource: procStartTime === null ? "registration" : "proc",
    ...(procStartTime === null
      ? {
          pidStartTimeNote:
            "/proc was not readable for this pid at registration, so this is the registration timestamp and " +
            "cannot prove the pid is the same process after a restart",
        }
      : {}),
    command: truncate(session.command ?? "", EXEC_WAKE_COMMAND_CHARS),
    startedAt: session.startedAt,
    notifyOnExit: session.notifyOnExit === true,
    ...(session.origin ? { origin: session.origin } : {}),
    ...(session.scopeKey ? { scopeKey: session.scopeKey } : {}),
    label: `${session.id.slice(0, 8)} ${truncate(session.command ?? "", EXEC_WAKE_LABEL_CHARS)}`,
  };
  registerDurableWake({
    kind: EXEC_WAKE_KIND,
    idempotencyKey: execWakeIdempotencyKey(session.id),
    sessionKey,
    agentId: resolveAgentIdFromSessionKey(sessionKey),
    createdAt: registeredAt,
    payload: payload as unknown as Record<string, unknown>,
  });
}

/** Does a kept exit record already hold this process id? A new command must not take it. */
export function isExecWakeIdTaken(processId: string): boolean {
  return getDurableWake(execWakeIdempotencyKey(processId)) !== undefined;
}

/**
 * Drop the exit record of a command a halt ended, so a restart cannot replay
 * its exit into the halted chat (review of the background-command halt,
 * finding 2). Only the record this command registered: the same chat and, when
 * both are known, the same pid, so another chat's record under a reused id is
 * never touched (finding 11).
 */
export function forgetExecExitWakeOf(session: Pick<ProcessSession, "id" | "sessionKey" | "pid">): void {
  const key = execWakeIdempotencyKey(session.id);
  const record = getDurableWake(key);
  if (!record || record.kind !== EXEC_WAKE_KIND || record.sessionKey !== session.sessionKey?.trim()) {
    return;
  }
  const payload = readExecWakePayload(record);
  if (payload?.pid !== undefined && session.pid !== undefined && payload.pid !== session.pid) {
    return;
  }
  forgetDurableWake(key);
}

/** A command from before a gateway restart that a chat is still owed the exit of. */
export type PreRestartExecCommand = {
  idempotencyKey: string;
  processId: string;
  /** Proven to be the same process by its /proc start time; only then may it be signalled. */
  provenPid?: number;
  /** Its pid is alive, but its start time was never read, so nothing proves it is this command's. */
  unproven?: true;
};

/**
 * The commands from before a restart whose exit `sessionKey` is still owed:
 * the exit records the ledger kept for it whose process this gateway does not
 * hold. A pid is offered only when the record proves it is the same process,
 * the proof a reload uses.
 */
export function findPreRestartExecCommands(
  sessionKey: string,
  isHeldHere: (processId: string) => boolean,
  /** The ledger as read once for a whole halt; read here when absent. */
  records: readonly DurableWakeRecord[] = listDurableWakes(),
): PreRestartExecCommand[] {
  const key = sessionKey.trim();
  const found: PreRestartExecCommand[] = [];
  for (const record of records) {
    if (record.kind !== EXEC_WAKE_KIND || record.sessionKey !== key) {
      continue;
    }
    const payload = readExecWakePayload(record);
    if (!payload || isHeldHere(payload.processId)) {
      continue;
    }
    found.push({
      idempotencyKey: record.idempotencyKey,
      processId: payload.processId,
      ...(isSameProcess(payload) && payload.pid !== undefined
        ? { provenPid: payload.pid }
        : payload.pidStartTimeSource !== "proc" && payload.pid !== undefined && isPidAlive(payload.pid)
          ? { unproven: true as const }
          : {}),
    });
  }
  return found;
}

/**
 * Is this pid still the process we registered?
 *
 * Only a /proc start time read at registration and matching now proves it. A
 * pid alone proves nothing: pids are recycled, and adopting a recycled one
 * would wake a chat when a stranger's process ends. Anything less than proof
 * is treated as "gone", which costs one honest wake and never a wrong one.
 */
function isSameProcess(payload: ExecWakePayload): boolean {
  if (payload.pid === undefined || payload.pidStartTimeSource !== "proc") {
    return false;
  }
  if (!isPidAlive(payload.pid)) {
    return false;
  }
  const current = getProcessStartTime(payload.pid);
  return current !== null && current === payload.pidStartTime;
}

function buildRestartWake(record: DurableWakeRecord, payload: ExecWakePayload, rearmed: boolean): DurableWakeInput {
  const shortId = payload.processId.slice(0, 8);
  const command = payload.command ? ` The command was: ${payload.command}` : "";
  const headline = rearmed
    ? `Exec finished (${shortId}, exit code unknown: the gateway restarted while it was running, so its exit ` +
      "status was not captured)."
    : `Exec finished while the gateway was restarting (${shortId}, exit code unknown).`;
  return {
    type: "exec-event",
    text:
      `${headline}${command}\n` +
      "No output was kept: a background command's output is held in memory and is not persisted across a " +
      "gateway restart.\n" +
      EXEC_COMPLETION_OWN_WORK_NOTE,
    ...(payload.origin ? { origin: payload.origin } : {}),
    severity: "warn",
    summaryLine: `Exec finished (${shortId}, exit code unknown after a gateway restart)`,
    rollupKey: `exec:${payload.processId}`,
    modelContextLimit: 1,
    data: {
      source: "exec",
      event: "restart-recovered",
      execSessionId: payload.processId,
      exitCode: null,
      exitSignal: null,
      outputRetained: false,
      restartRecovered: true,
      rearmed,
      startedAt: payload.startedAt,
      sessionKey: record.sessionKey,
    },
  };
}

type PidWatch = {
  payload: ExecWakePayload;
  record: DurableWakeRecord;
  resolve: (wake: DurableWakeInput | undefined) => void;
  /** Stop watching once the record would have aged out anyway. */
  giveUpAt: number;
};

type ExecWakeWatchState = {
  watches: Map<string, PidWatch>;
  timer?: ReturnType<typeof setInterval>;
};

const watchState = resolveGlobalSingleton(
  Symbol.for("player-one.exec-wake-pid-watch.v1"),
  (): ExecWakeWatchState => ({ watches: new Map() }),
);

function pollPidWatches(now = Date.now()): void {
  for (const [key, watch] of watchState.watches.entries()) {
    if (now >= watch.giveUpAt) {
      watchState.watches.delete(key);
      watch.resolve(undefined);
      continue;
    }
    if (isSameProcess(watch.payload)) {
      continue;
    }
    watchState.watches.delete(key);
    watch.resolve(buildRestartWake(watch.record, watch.payload, true));
  }
  if (watchState.watches.size === 0 && watchState.timer) {
    clearInterval(watchState.timer);
    watchState.timer = undefined;
  }
}

function watchPidExit(record: DurableWakeRecord, payload: ExecWakePayload): Promise<DurableWakeInput | undefined> {
  return new Promise((resolve) => {
    watchState.watches.set(record.idempotencyKey, {
      payload,
      record,
      resolve,
      giveUpAt: record.createdAt + DURABLE_WAKE_MAX_AGE_MS,
    });
    watchState.timer ??= (() => {
      const timer = setInterval(() => pollPidWatches(), EXEC_WAKE_PID_POLL_MS);
      timer.unref?.();
      return timer;
    })();
  });
}

/** Test seam: drive the pid watcher without waiting on its interval. */
export function pollExecWakePidWatchesForTests(now?: number): void {
  pollPidWatches(now);
}

/** Test seam: the watcher map is process-global. */
export function resetExecWakeWatchesForTests(): void {
  for (const watch of watchState.watches.values()) {
    watch.resolve(undefined);
  }
  watchState.watches.clear();
  if (watchState.timer) {
    clearInterval(watchState.timer);
    watchState.timer = undefined;
  }
}

// ── the per-chat wake budget ────────────────────────────────────────────────

type DeferredExecWake = { execSessionId: string; line: string; origin?: MessageOrigin };
type ExecWakeBudget = {
  /** Delivery times inside the current window, oldest first. */
  wakes: number[];
  deferred: DeferredExecWake[];
  timer?: ReturnType<typeof setTimeout>;
};

const execWakeBudgets = resolveGlobalSingleton(
  Symbol.for("player-one.exec-completion-wake-budget.v1"),
  () => new Map<string, ExecWakeBudget>(),
);

function wakeBudget(sessionKey: string): ExecWakeBudget {
  const existing = execWakeBudgets.get(sessionKey);
  if (existing) {
    return existing;
  }
  const created: ExecWakeBudget = { wakes: [], deferred: [] };
  execWakeBudgets.set(sessionKey, created);
  return created;
}

/**
 * Drop the exits a chat's budget is holding back for its summary: a halt does
 * not let them wake the halted chat within the hour (re-check of the
 * background-command halt, N7). Their ledger records go with the halt's.
 */
export function dropDeferredExecWakes(sessionKey: string): void {
  const budget = execWakeBudgets.get(sessionKey);
  if (budget) {
    budget.deferred = [];
  }
}

/** Take a slot if the rolling window has one. Records the delivery when it does. */
export function claimExecWakeSlot(sessionKey: string, now = Date.now()): boolean {
  const budget = wakeBudget(sessionKey);
  budget.wakes = budget.wakes.filter((at) => now - at < EXEC_WAKE_WINDOW_MS);
  if (budget.wakes.length >= MAX_EXEC_WAKES_PER_SESSION_PER_HOUR) {
    return false;
  }
  budget.wakes.push(now);
  return true;
}

export function deferExecWake(sessionKey: string, entry: DeferredExecWake, deliver: typeof deliverSystemSessionInput) {
  wakeBudget(sessionKey).deferred.push(entry);
  scheduleExecWakeSummary(sessionKey, deliver);
}

function scheduleExecWakeSummary(sessionKey: string, deliver: typeof deliverSystemSessionInput): void {
  const budget = wakeBudget(sessionKey);
  if (budget.timer || budget.deferred.length === 0) {
    return;
  }
  const oldest = budget.wakes[0];
  const dueAt = oldest === undefined ? Date.now() : oldest + EXEC_WAKE_WINDOW_MS;
  const waitMs = Math.max(1_000, dueAt - Date.now());
  budget.timer = setTimeout(() => {
    budget.timer = undefined;
    void flushDeferredExecWakes(sessionKey, deliver);
  }, waitMs);
  budget.timer.unref?.();
}

/** One summary for everything that finished while the chat was over budget. */
async function flushDeferredExecWakes(sessionKey: string, deliver: typeof deliverSystemSessionInput): Promise<void> {
  const budget = execWakeBudgets.get(sessionKey);
  if (!budget || budget.deferred.length === 0) {
    return;
  }
  if (!claimExecWakeSlot(sessionKey)) {
    scheduleExecWakeSummary(sessionKey, deliver);
    return;
  }
  const deferred = budget.deferred.splice(0);
  const shown = deferred.slice(0, EXEC_WAKE_SUMMARY_MAX_ENTRIES);
  const hidden = deferred.length - shown.length;
  const text =
    `${deferred.length} more background command${deferred.length === 1 ? "" : "s"} finished while this chat was over ` +
    `its wake budget of ${MAX_EXEC_WAKES_PER_SESSION_PER_HOUR} an hour:\n` +
    shown.map((entry) => `- ${entry.line}`).join("\n") +
    (hidden > 0 ? `\n- and ${hidden} more` : "") +
    `\n${EXEC_COMPLETION_OWN_WORK_NOTE}`;
  let summaryOrigin: MessageOrigin | undefined;
  for (const entry of deferred) {
    if (entry.origin) {
      summaryOrigin = summaryOrigin === undefined ? entry.origin : moreOutsideOrigin(summaryOrigin, entry.origin);
    }
  }
  try {
    await deliver({
      sessionKey,
      idempotencyKey: `exec-completion-summary:${deferred[0].execSessionId}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "exec-event",
        text,
        ...(summaryOrigin ? { origin: summaryOrigin } : {}),
        severity: "info",
        rollupKey: `exec-summary:${deferred[0].execSessionId}`,
        modelContextLimit: 1,
        data: {
          source: "exec",
          event: "summary",
          deferredCount: deferred.length,
          execSessionIds: deferred.map((entry) => entry.execSessionId),
        },
      },
    });
    // The summary reported these exits, so their ledger records are done. Left
    // pending they would be delivered again on the next boot, under their own
    // key, as a restart-recovered wake for a command the chat has already been
    // told about.
    forgetDurableWakes(deferred.map((entry) => execWakeIdempotencyKey(entry.execSessionId)));
  } catch (error) {
    logWarn(`exec completion summary failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Test seam: bring the rolling window forward and deliver whatever is held
 * back, so a suite proves the summary without waiting an hour.
 */
export async function flushExecWakeSummaryForTests(
  sessionKey: string,
  deliver: typeof deliverSystemSessionInput,
): Promise<void> {
  const budget = execWakeBudgets.get(sessionKey);
  if (budget) {
    budget.wakes = [];
    if (budget.timer) {
      clearTimeout(budget.timer);
      budget.timer = undefined;
    }
  }
  await flushDeferredExecWakes(sessionKey, deliver);
}

/** Test seam: the budget is process-global, so a suite must be able to clear it. */
export function resetExecWakeBudgetsForTests(): void {
  for (const budget of execWakeBudgets.values()) {
    if (budget.timer) {
      clearTimeout(budget.timer);
    }
  }
  execWakeBudgets.clear();
}

/**
 * The ledger's send for this kind: the per-chat rate limit, then delivery.
 *
 * A wake the budget holds back is reported "deferred", which leaves the ledger
 * record pending: the summary above owns it from then on, and retires it when
 * it lands. A restart in between still reports the exit, because the record
 * outlived the in-memory buffer.
 */
export function createExecWakeSend(deliver: typeof deliverSystemSessionInput): DurableWakeSend {
  return async ({ sessionKey, idempotencyKey, wake }) => {
    if (!claimExecWakeSlot(sessionKey)) {
      const execSessionId = idempotencyKey.slice("exec-completion:".length);
      deferExecWake(
        sessionKey,
        {
          execSessionId,
          line: wake.summaryLine ?? firstLine(wake.text),
          ...(wake.origin ? { origin: wake.origin } : {}),
        },
        deliver,
      );
      return "deferred";
    }
    await deliver({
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
        ...(wake.modelContextLimit === undefined ? {} : { modelContextLimit: wake.modelContextLimit }),
        ...(wake.data ? { data: wake.data } : {}),
      },
    });
    return "delivered";
  };
}

function firstLine(text: string): string {
  const [line] = text.split("\n");
  return line ?? text;
}

export const execWakeHandler: DurableWakeHandler = {
  kind: EXEC_WAKE_KIND,
  // The operator's switch, read at reload time rather than at registration:
  // a platform that has since turned exit notification off must not be woken
  // by a queue the previous configuration built.
  enabled: () => loadConfig().tools?.exec?.notifyOnExit !== false,
  describe: (record) => {
    const payload = readExecWakePayload(record);
    if (!payload) {
      return `${EXEC_WAKE_KIND} ${record.idempotencyKey}`;
    }
    return `exec ${payload.processId.slice(0, 8)} (pid ${payload.pid ?? "n/a"}) ${truncate(payload.command, EXEC_WAKE_LABEL_CHARS)}`;
  },
  scopeKey: (record) => readExecWakePayload(record)?.scopeKey ?? record.sessionKey,
  send: createExecWakeSend(deliverSystemSessionInput),
  reload: (record): DurableWakeAction => {
    const payload = readExecWakePayload(record);
    if (!payload) {
      return { action: "drop" };
    }
    if (isSameProcess(payload)) {
      // Still running, and provably the same process. Watch it out and wake
      // the chat the ordinary way when it ends.
      return { action: "rearm", finished: watchPidExit(record, payload) };
    }
    return { action: "deliver", wake: buildRestartWake(record, payload, false) };
  },
};

/**
 * Wire this producer into the ledger.
 *
 * Called from the gateway's boot, NOT at module load: this module and the
 * ledger are in one import cycle through the session-input delivery graph, and
 * a registration that runs while the ledger is still evaluating throws at
 * import time. The composition root is the right place for the wiring anyway.
 */
export function registerExecWakeHandler(): void {
  registerDurableWakeHandler(execWakeHandler);
}
