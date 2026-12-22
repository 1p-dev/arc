import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import type { SessionDeath } from "../agents/session-end-notice.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { waitForBootWindowToClear } from "../infra/boot-window.js";
import { getJournalDb } from "../journal/database.js";
import { readOpenSessionWaits, type OpenSessionWait } from "../journal/open-waits.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import type { WakeWaitersResult } from "./wait-wakes.js";

/**
 * One pass after boot over open journal waits on a session (`waitsOn: { kind: "session" }`) whose session ended
 * while nothing was there to wake them: a coding harness's turn that ended, or a run that died, while the gateway
 * was down or before this check existed, and a session moved to the Trash meanwhile. Live ends wake their
 * waiters as they happen (`session-end-notices.ts`); this finds only what those missed.
 *
 * - Off the boot path: it waits for the gateway to report ready and the loop to go quiet
 *   (`infra/boot-window.ts`), then `SESSION_WAIT_BOOT_CHECK_DELAY_MS` more, then runs once.
 * - Bounded: at most `SESSION_WAIT_BOOT_CHECK_LIMIT` waits from the last `SESSION_WAIT_BOOT_CHECK_MAX_AGE_MS`,
 *   two index range seeks (`readOpenSessionWaits`), then one row lookup per distinct watched session.
 * - At most once per wait: the wake is the live path's own (`wakeSessionEndWaiters`), keyed `wait-ended:<entryId>`,
 *   which the session-input queue and its receipts refuse a second time across restarts.
 * - Only an end after the wait was written wakes it (`writtenBefore`): a harness waited on between turns has not
 *   ended for that wait. A stop, a cooldown wait and a run still marked running wake nothing, as live.
 */

export const SESSION_WAIT_BOOT_CHECK_DELAY_MS = 60_000;
export const SESSION_WAIT_BOOT_CHECK_LIMIT = 200;
export const SESSION_WAIT_BOOT_CHECK_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export const SESSION_WAIT_BOOT_CHECK_EVENTS = {
  done: "session-wait-boot-check",
  failed: "session-wait-boot-check-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/session-wait-boot"), "session-wait-boot");
  return taggedLog;
}

type WatchedRow = Partial<Pick<SessionEntry, "acp" | "status" | "endedAt" | "sessionId" | "label">>;

export type SessionWaitBootCheckDeps = {
  now: () => number;
  readOpenWaits: (params: { nowMs: number; maxAgeMs: number; limit: number }) => OpenSessionWait[];
  /** The watched session's row by its canonical key, or undefined when there is none. */
  readSession: (ref: string) => { canonicalKey: string; row: WatchedRow | undefined };
  isTrashed: (sessionKey: string, sessionId: string) => boolean;
  isHarness: (sessionKey: string, row: WatchedRow) => boolean;
  wake: (params: {
    sessionKey: string;
    outcome: "died" | "closed" | "ended";
    label?: string;
    died?: SessionDeath;
    writtenBefore?: number;
  }) => Promise<WakeWaitersResult>;
};

export type SessionWaitBootCheckSummary = {
  /** Open session waits read. */
  waits: number;
  /** Distinct watched sessions found ended, closed or dead. */
  ended: number;
  woken: number;
};

function gatewayDeps(): SessionWaitBootCheckDeps {
  return {
    now: Date.now,
    readOpenWaits: (params) => readOpenSessionWaits(getJournalDb(), params),
    readSession: (ref) => {
      const loaded = loadSessionEntry(ref);
      return { canonicalKey: loaded.canonicalKey, row: loaded.entry ?? undefined };
    },
    isTrashed: isChatGenerationTrashed,
    isHarness: isHarnessSessionRow,
    wake: async (params) => {
      // The live path's own wake, loaded as it loads it (`session-end-notices.ts`).
      const { wakeSessionEndWaiters } = await import("./wait-wakes.runtime.js");
      return await wakeSessionEndWaiters(params);
    },
  };
}

/** How the watched session's row says it ended, if it did in a way a live end wakes for; undefined otherwise. */
function endOf(
  ref: string,
  row: WatchedRow,
  deps: SessionWaitBootCheckDeps,
): { outcome: "died" | "closed" | "ended"; died?: SessionDeath; at?: number } | undefined {
  if (row.sessionId && deps.isTrashed(ref, row.sessionId)) {
    return { outcome: "closed" };
  }
  if (!deps.isHarness(ref, row) || typeof row.endedAt !== "number" || !Number.isFinite(row.endedAt)) {
    return undefined;
  }
  switch (row.status) {
    case "done":
      return { outcome: "ended", at: row.endedAt };
    case "failed":
      return { outcome: "died", died: "run-failed", at: row.endedAt };
    case "timeout":
      return { outcome: "died", died: "timed-out", at: row.endedAt };
    default:
      // running (boot recovery owns it), killed (a stop), waiting (a cooldown): no wake, as live.
      return undefined;
  }
}

/** The one pass. Never throws. */
export async function recheckSessionWaitsAtBoot(
  deps: SessionWaitBootCheckDeps = gatewayDeps(),
): Promise<SessionWaitBootCheckSummary> {
  const summary: SessionWaitBootCheckSummary = { waits: 0, ended: 0, woken: 0 };
  let waits: OpenSessionWait[];
  try {
    waits = deps.readOpenWaits({
      nowMs: deps.now(),
      maxAgeMs: SESSION_WAIT_BOOT_CHECK_MAX_AGE_MS,
      limit: SESSION_WAIT_BOOT_CHECK_LIMIT,
    });
  } catch (error) {
    log().warn(
      { evt: SESSION_WAIT_BOOT_CHECK_EVENTS.failed, error: String(error) },
      "could not read open session waits",
    );
    return summary;
  }
  summary.waits = waits.length;
  const seen = new Set<string>();
  for (const wait of waits) {
    const ref = wait.ref.trim();
    if (!ref || seen.has(ref)) {
      continue;
    }
    seen.add(ref);
    try {
      const { canonicalKey, row } = deps.readSession(ref);
      if (seen.has(canonicalKey) && canonicalKey !== ref) {
        continue;
      }
      seen.add(canonicalKey);
      const end = row ? endOf(canonicalKey, row, deps) : undefined;
      if (!row || !end) {
        continue;
      }
      summary.ended += 1;
      const label = row.label?.trim();
      const result = await deps.wake({
        sessionKey: canonicalKey,
        outcome: end.outcome,
        ...(label ? { label } : {}),
        ...(end.died ? { died: end.died } : {}),
        ...(end.at !== undefined ? { writtenBefore: end.at } : {}),
      });
      summary.woken += result.woken;
    } catch (error) {
      log().warn(
        { evt: SESSION_WAIT_BOOT_CHECK_EVENTS.failed, ref, error: String(error) },
        "could not re-check a session wait",
      );
    }
  }
  if (summary.woken > 0) {
    log().info({ evt: SESSION_WAIT_BOOT_CHECK_EVENTS.done, ...summary }, "woke session waits whose session ended");
  }
  return summary;
}

/**
 * Run the pass once, off the boot path: after the gateway reports ready and the loop is quiet, then
 * `SESSION_WAIT_BOOT_CHECK_DELAY_MS`. `signal` is the gateway's close (`boot-jobs.ts`), which cancels the wait.
 */
export async function runSessionWaitBootCheck(
  signal: AbortSignal,
  opts: {
    waitForBootWindow?: () => Promise<unknown>;
    delayMs?: number;
    deps?: SessionWaitBootCheckDeps;
  } = {},
): Promise<SessionWaitBootCheckSummary | undefined> {
  await (opts.waitForBootWindow ?? (() => waitForBootWindowToClear()))();
  if (signal.aborted) {
    return undefined;
  }
  try {
    await sleepWithAbort(opts.delayMs ?? SESSION_WAIT_BOOT_CHECK_DELAY_MS, signal);
  } catch {
    return undefined;
  }
  if (signal.aborted) {
    return undefined;
  }
  return await recheckSessionWaitsAtBoot(opts.deps);
}
