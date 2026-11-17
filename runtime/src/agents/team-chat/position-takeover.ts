/**
 * What a session that takes a position over gets from its last holder beside
 * the label (Frank, 2026-11-17; private-repo
 * `1p/plans/arc/sections/02-the-tree.md`, "Positions"). The take-over itself is
 * the start by label (`label-takeover.ts`); this is the rest of it, said out
 * loud: the start's result counts what came and what did not, and one system
 * entry tells the new session the same before its first message.
 *
 * - **Open todo items** move in the claim's own store write, so they move
 *   once however many starts race for the label.
 * - **Pins** are copied before the claim, after the start's own, which win
 *   (`pins-service.ts` `pinInherited`). A copy, so a start whose claim is
 *   refused, and whose session is removed, took nothing from the holder.
 * - **Locks** the holder held or waited for are released after the claim and
 *   named, since the new session cannot know how far the work under them got
 *   (`locks/service.ts` `releaseLocksOfSessions`).
 * - **Reports**, the sessions whose lead was the holder, come under the new
 *   session through the move lane's writer, each told once
 *   (`position-reports.ts`); so a holder that died with them still running
 *   can be replaced.
 * - **Wakes**, where its deadlines are: those its halt removed are taken off
 *   its row by the claim, and after it set again for the new session when
 *   still to come, or listed when their time went by while the position was
 *   empty; those of a holder that ended without a halt are moved to it
 *   (`gateway/session-wake-jobs.ts`).
 *
 * Everything after the claim is best effort: the label has passed by then, and
 * undoing a start that holds its position would leave the position empty.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import { takeOverGatewaySessionWakes } from "../../gateway/session-run-stop.js";
import { NO_WAKES_TAKEN_OVER, type WakesTakenOver } from "../../gateway/session-wake-jobs.js";
import { appendSystemEntryMakingTranscript } from "../../gateway/system-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { releaseLocksOfSessions } from "../../locks/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type PinNotCarried, pinInherited } from "../pins/pins-service.js";
import { readPinTargetEntry } from "../pins/pins-store.js";
import { type HaltedWake, wakeDueAtMs } from "../session-wakes.js";
import type { PlannedLabelTakeover } from "./label-takeover.js";
import { type ReportsRepointed, repointPositionReports } from "./position-reports.js";
import { describePositionTakeOver } from "./position-takeover-entry.js";

const log = createSubsystemLogger("agents/team-chat");

/** The pins a new session got from the position's last holder, and those it did not. */
export type PinsInherited = {
  carried: number;
  notCarried: PinNotCarried[];
  /** The 64 KB warning, when the copies took the session's pins past it. */
  warning?: string;
  /** The holder's pins could not be read, so none were copied. */
  unreadable?: true;
};

/**
 * What the start's result says the take-over passed on: a count of each kind
 * that came, and of each that did not, the second only when something did not.
 */
export type PositionTakeOverReport = {
  tookOver: { todos: number; pins: number; timers: number; reports: number };
  /** How many did not come, or that the holder's pins could not be read at all. */
  notMoved?: { pins?: number | "unreadable"; timers?: number; reports?: number };
  /** The one-shot wakes whose time went by while the position was empty, which did not fire. */
  timersPassed?: Array<{ name: string; dueAt?: string }>;
  /** The locks the holder held, released; "failed" when the lock store could not give them all up. */
  locksReleased?: string[] | "failed";
  /** The locks it was queued for, whose queues it left: no work began under them. */
  lockWaitsLeft?: string[];
};

/** At most this many passed wakes are listed in the result; the entry names them too. */
const MAX_PASSED_LISTED = 20;

/** What the take-over's last part does outside the session store, for tests to stand in for. */
export type SettleDeps = {
  appendEntry: typeof appendSystemEntryMakingTranscript;
  releaseLocks: (sessionKey: string) => Promise<{ released: string[]; left: string[] }>;
  takeOverWakes: typeof takeOverGatewaySessionWakes;
  repointReports: typeof repointPositionReports;
};

const DEFAULT_SETTLE_DEPS: SettleDeps = {
  appendEntry: (params) => appendSystemEntryMakingTranscript(params),
  releaseLocks: (sessionKey) => releaseLocksOfSessions([sessionKey]),
  takeOverWakes: (params) => takeOverGatewaySessionWakes(params),
  repointReports: (params) => repointPositionReports(params),
};

/** What became of the holder's locks: those released and those whose queues it left, or that it failed. */
export type LocksGivenUp = { released: string[]; left: string[] } | "failed";

/** Copy the holder's pins to the new session, the start's own already in place. Never throws. */
export async function inheritPositionPins(params: {
  cfg: PlayerOneConfig;
  plan: PlannedLabelTakeover;
  newSessionKey: string;
}): Promise<PinsInherited> {
  try {
    const holder = readPinTargetEntry(params.plan.holderKey);
    if (!holder) {
      return { carried: 0, notCarried: [] };
    }
    return await pinInherited(
      {
        cfg: params.cfg,
        sessionKey: params.newSessionKey,
        self: false,
        pinnedBy: { sessionKey: params.plan.holderKey, label: params.plan.label },
        ownerRuns: readPinTargetEntry(params.newSessionKey)?.ownerAuthority === true,
        now: Date.now(),
      },
      { entry: holder, pinner: { sessionKey: params.plan.holderKey, label: params.plan.label } },
    );
  } catch (error) {
    log.warn("the position's pins were not copied", {
      evt: "position-pins-not-inherited",
      holder: params.plan.holderKey,
      newSession: params.newSessionKey,
      error: formatErrorMessage(error),
    });
    return { carried: 0, notCarried: [], unreadable: true };
  }
}

/**
 * After the claim: tell the new session what it took over, and say the same to
 * the start's result. The entry is written before the start's first message is
 * delivered, so it is read with that message.
 */
export async function settlePositionTakeOver(params: {
  plan: PlannedLabelTakeover;
  newSessionKey: string;
  todos: number;
  pins: PinsInherited;
  /** The wakes the holder's halt removed, taken off its row by the claim. */
  wakes?: HaltedWake[];
  deps?: Partial<SettleDeps>;
}): Promise<PositionTakeOverReport> {
  const { plan, newSessionKey, todos, pins } = params;
  const deps: SettleDeps = { ...DEFAULT_SETTLE_DEPS, ...params.deps };
  let locks: LocksGivenUp;
  try {
    locks = await deps.releaseLocks(plan.holderKey);
  } catch (error) {
    locks = "failed";
    log.warn("the position's last holder kept its locks", {
      evt: "position-takeover-locks-not-released",
      holder: plan.holderKey,
      error: formatErrorMessage(error),
    });
  }
  let wakes: WakesTakenOver;
  try {
    wakes = await deps.takeOverWakes({ fromKey: plan.holderKey, toKey: newSessionKey, halted: params.wakes ?? [] });
  } catch (error) {
    // Those taken off the holder's row are named, for the new session to set itself.
    wakes = { ...NO_WAKES_TAKEN_OVER, failed: [...(params.wakes ?? [])], liveUnread: true };
    log.warn("the position's wakes were not passed on", {
      evt: "position-takeover-wakes-not-passed",
      holder: plan.holderKey,
      error: formatErrorMessage(error),
    });
  }
  // Last before the entry: the reports hear of the new holder once it has
  // everything else, and the old holder's locks and wakes are already passed.
  let reports: ReportsRepointed;
  try {
    reports = await deps.repointReports({
      fromKey: plan.holderKey,
      toKey: newSessionKey,
      idempotencyKey: `position-taken-over:${newSessionKey}`,
    });
  } catch (error) {
    reports = { moved: [], notMoved: [] };
    log.warn("the position's reports were not moved", {
      evt: "position-takeover-reports-not-moved",
      holder: plan.holderKey,
      error: formatErrorMessage(error),
    });
  }
  const notMoved = {
    ...(pins.unreadable
      ? { pins: "unreadable" as const }
      : pins.notCarried.length > 0
        ? { pins: pins.notCarried.length }
        : {}),
    ...(wakes.failed.length + wakes.stuck.length > 0 ? { timers: wakes.failed.length + wakes.stuck.length } : {}),
    ...(reports.notMoved.length > 0 ? { reports: reports.notMoved.length } : {}),
  };
  const report: PositionTakeOverReport = {
    tookOver: {
      todos,
      pins: pins.carried,
      timers: wakes.set.length + wakes.rebound.length,
      reports: reports.moved.length,
    },
    ...(Object.keys(notMoved).length > 0 ? { notMoved } : {}),
    ...(wakes.passed.length > 0
      ? {
          timersPassed: wakes.passed.slice(0, MAX_PASSED_LISTED).map((wake) => {
            const due = wakeDueAtMs(wake);
            return { name: wake.job.name, ...(due !== undefined ? { dueAt: new Date(due).toISOString() } : {}) };
          }),
        }
      : {}),
    ...(locks === "failed" ? { locksReleased: "failed" as const } : {}),
    ...(locks !== "failed" && locks.released.length > 0 ? { locksReleased: locks.released } : {}),
    ...(locks !== "failed" && locks.left.length > 0 ? { lockWaitsLeft: locks.left } : {}),
  };
  try {
    const written = await deps.appendEntry({
      sessionKey: newSessionKey,
      type: "position-taken-over",
      text: describePositionTakeOver({ plan, todos, pins, locks, wakes, reports }),
      // The wakes that could not be set are the only copy left: kept whole here.
      data: {
        label: plan.label,
        holder: plan.holderKey,
        movedTo: plan.movedTo,
        ...report,
        ...(wakes.failed.length > 0 ? { timersNotSet: wakes.failed } : {}),
      },
      idempotencyKey: `position-taken-over:${newSessionKey}`,
    });
    if (!written.ok) {
      throw new Error(written.error ?? "not written");
    }
  } catch (error) {
    log.warn("the new session was not told what it took over", {
      evt: "position-takeover-entry-not-written",
      newSession: newSessionKey,
      error: formatErrorMessage(error),
    });
  }
  log.info("position taken over", {
    evt: "position-takeover",
    holder: plan.holderKey,
    newSession: newSessionKey,
    todos,
    pins: pins.carried,
    pinsNotCarried: pins.notCarried.length,
    locksReleased: locks === "failed" ? "failed" : locks.released.length,
    lockWaitsLeft: locks === "failed" ? 0 : locks.left.length,
    timers: wakes.set.length + wakes.rebound.length,
    timersPassed: wakes.passed.length,
    timersNotMoved: wakes.failed.length + wakes.stuck.length,
    reports: reports.moved.length,
    reportsNotMoved: reports.notMoved.length,
  });
  return report;
}
