/**
 * Flow-run rehydration: what happens to a run that was in flight when the
 * runtime restarted (operator ruling, 2026-09-02 -- "flow runs must survive a
 * platform restart").
 *
 * ---------------------------------------------------------------------------
 * The reaper this replaces, and why it existed
 * ---------------------------------------------------------------------------
 * An artifact is a CHILD PROCESS. It does not survive a gateway restart, so a
 * `flow_runs` row still reading `running` after a boot names a process that no
 * longer exists and that nothing will ever finish. Leaving it alone would show
 * a dead run as live for ever, so `reconcileOrphanedRunsOnBoot` settled it: open
 * waits -> `suspended`, no open waits -> `failed` (`orphaned_on_boot`). That
 * reasoning is sound and is kept.
 *
 * Its defect was the RESUMABILITY TEST, not the reaping. It asked exactly one
 * question -- "does this run have an open `flow_run_waits` row?" -- and so:
 *
 *   1. it never looked at `pending_asks`, the table that holds every quorum,
 *      approval and human wait with its own absolute idle+hard deadlines and
 *      its own sweep. A run interrupted between `rt.askHuman` and the
 *      `rt.await` that subscribes to it holds a fully durable, fully
 *      answerable question -- and was failed as unrecoverable;
 *   2. it never looked at `suspended` runs at all. A run whose wake was
 *      CONSUMED by the dispatcher (`markMatched` is terminal; no sweep reopens
 *      it) and whose resume process then died with the gateway sits `suspended`
 *      with nothing outstanding: not reaped, but never resumed either, counted
 *      as live for ever and visible to nobody. The silent twin of the reap.
 *
 * ---------------------------------------------------------------------------
 * The two classes, and what each gets
 * ---------------------------------------------------------------------------
 * REHYDRATE -- the run holds a live continuation: an open wait, an open ask, or
 * a non-terminal child. Nothing was executing; the whole continuation is on
 * disk. Status is normalised to `suspended` and the existing DB-derived
 * machinery drives it from there. Nothing needs re-arming in memory, and that
 * is the property worth naming: the dispatcher re-reads `listOpenWaits` on
 * every event (there is no in-memory subscription to lose) and the sweep
 * re-derives every deadline from a persisted ABSOLUTE wallclock
 * (`flow_run_waits.awakeAt`, `pending_asks.idleDeadline` / `hardDeadline`)
 * against `now` -- never from an elapsed-relative timer -- so a deadline that
 * expired during the downtime fires on the first tick after boot instead of
 * restarting its clock. The one thing that DOES need re-arming is (1) above:
 * an open ask with no wait listening to it gets its correlation wait
 * re-registered here.
 *
 * FAIL, LOUDLY, WITH A MARKER -- nothing is outstanding. Crash consistency
 * mid-step is a bigger contract than this change takes on, so these still
 * settle `failed` with `terminalReason: "orphaned_on_boot"` (unchanged, so
 * nothing keyed on that value moves). What changes is that the `run_interrupted`
 * event now says WHICH kind of interruption it was and whether the work is
 * recoverable in principle:
 *   - a `matched` / `timed_out` wait exists -> a wake was consumed and handed
 *     to a process that is gone. `resumable: true`, with the wait that was
 *     consumed and when.
 *   - nothing consumed either -> genuinely mid-step. `resumable: false`.
 * A `suspended` run in this state used to get nothing at all.
 *
 * ---------------------------------------------------------------------------
 * When it runs
 * ---------------------------------------------------------------------------
 * AFTER the boot window, on the `waitForBootWindowToClear` precedent the
 * sandbox jail sweep set (#669): wait for ready, then for a run of quiet event
 * loop samples, both capped. Never inside the boot window, where it used to sit
 * -- fired from `register()` through `bootRun`, nine lines after the dispatcher
 * had already started the 10s sweep it races. And never fatally: a failure
 * marks the boot degraded and is swallowed, because a gateway that cannot
 * rehydrate flow runs must still serve chat.
 *
 * Running after boot means the dispatcher is already live, so a run this
 * process has ALREADY touched must not be classified: the `updatedAt` guard
 * below is what makes that safe.
 *
 * ---------------------------------------------------------------------------
 * Why this cannot become an endless loop (operator question, 2026-09-02)
 * ---------------------------------------------------------------------------
 * "Recover on every boot" is one bad row away from "crash-loop on every boot",
 * so the three properties that make that impossible are stated here rather than
 * left to be inferred from the control flow:
 *
 *   1. ISOLATION. Nothing in this module can reach the gateway. Every run is
 *      wrapped individually, the whole pass is wrapped again, and the call site
 *      is a fire-and-forget IIFE with its own catch. A run that throws costs one
 *      attempt; a pass that throws marks the boot degraded and the gateway
 *      serves on. There is no path from a poisoned run to a failed boot, which
 *      is the only way a restart loop could start.
 *   2. A BOUNDED, PERSISTED COUNTER. Each failed attempt writes a durable
 *      `rehydration_failed` record on the run itself, so the count survives the
 *      restart that produced it. At `MAX_REHYDRATION_ATTEMPTS` the run is
 *      quarantined -- settled terminal, its waits orphaned -- and terminal runs
 *      are invisible to `getActiveRuns`, so the next boot cannot even see it.
 *      The loop is not throttled, it is closed.
 *   3. FIRE-ONCE WAKES. A wait fires once and once only: the sweep selects
 *      `status = 'open'` and the act of firing marks it `matched` or
 *      `timed_out`, both terminal, and no sweep reopens either. A deadline that
 *      expired during a week of downtime therefore fires on the first tick after
 *      boot and never again -- it does not fire once per missed interval, and it
 *      does not re-fire on the next boot.
 *
 * What is NOT bounded here, and is deliberately out of this module's scope: a
 * run that resumes, makes no progress, and re-suspends on a fresh wait is a
 * loop in the DISPATCHER's resume lifecycle, not in boot. It exists today,
 * independently of restarts, and capping it means counting progress on the
 * per-wake hot path that every flow run takes -- a different blast radius from
 * a once-per-boot sweep. Flagged for review rather than bolted on here.
 */

import {
  getActiveRuns,
  applyTransition,
  getChildRunIds,
  getRun,
  listEvents,
  appendRuntimeEvent,
} from "../store/runs.js";
import { listWaitsForRun, createWait, markOrphaned } from "./run-waits.js";
import { listAsks } from "./pending-asks.js";
import { waitForBootWindowToClear, type BootWindowWait } from "../../infra/boot-window.js";
import { markStartupDegraded } from "../../infra/startup-degraded.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { FlowRun } from "../lib/types.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);

/**
 * ONE rehydration gate across BOTH module graphs, and across the passes of
 * `register()`. Same reason as the sandbox sweep's: the plugin loader evaluates
 * this module a second time, and a per-graph flag would let the sweep run
 * twice. Scheduling and doing are gated separately so the extra contexts do not
 * each sit through the boot-window wait before finding the work already done.
 */
const gate = resolveGlobalSingleton(
  Symbol.for("easy.flowdown.run-rehydration"),
  () => ({ done: false, scheduled: false }),
) as { done: boolean; scheduled: boolean };

/**
 * Reopen the gate. `vi.resetModules()` hands a test a fresh module but the SAME
 * singleton, so a suite that needs more than one pass has to say so. Not on any
 * seam; test-only.
 */
export function resetFlowRunRehydrationGateForTests(): void {
  gate.done = false;
  gate.scheduled = false;
}

export type RehydrationVerdict =
  | { action: "rehydrate"; reason: "open_wait" | "open_ask" | "live_child"; rearmAsk?: string }
  | { action: "fail"; reason: "wake_consumed" | "mid_step"; consumedWaitId?: string; consumedAt?: string }
  | { action: "skip"; reason: "terminal" | "active_process" | "touched_this_process" };

export type RehydrationDeps = {
  /** True when THIS process is already running an artifact for the run. */
  hasActiveArtifact?: (runId: string) => boolean;
  /** ISO instant this process started; runs touched after it are this process's. */
  processStartedAt?: string;
  waitForBootWindow?: () => Promise<BootWindowWait>;
};

export type RehydrationResult = {
  rehydrated: string[];
  failed: string[];
  /** Rehydration threw for these; each got a counted, durable failure record. */
  failedToRehydrate: string[];
  /** Gave up on these: too many failed rehydrations. A human decides now. */
  quarantined: string[];
  rearmedAsks: number;
};

/**
 * How many boots may fail to rehydrate one run before it is quarantined.
 *
 * Three, and the number is a judgement about what a rehydration failure USUALLY
 * is: deterministic. A corrupt row, an artifact snapshot that no longer parses,
 * a constraint the run's own history violates -- none of those get better by
 * being retried, and retrying them means re-running the same failure on every
 * boot for ever, which is the endless loop this cap exists to make impossible.
 * The reason it is not one: a rehydration failure CAN be transient (a database
 * busy during a rolling restart, a disk blip mid-deploy), and three attempts
 * span three separate platform restarts -- days of opportunity on a tenant that
 * restarts on deploys -- which is generous for a transient and still bounded.
 *
 * The counter is DERIVED, never carried: it is the number of durable
 * `rehydration_failed` records in the run's own event log, so it survives a
 * restart by construction, cannot drift from what actually happened, and needs
 * no column of its own.
 */
export const MAX_REHYDRATION_ATTEMPTS = 3;

/** Boots that have already failed to rehydrate this run. */
export function priorRehydrationFailures(runId: string): number {
  try {
    return listEvents({ runId, kinds: ["run_interrupted"], limit: 200 }).filter(
      (e) =>
        (e.payload as { interruption?: unknown } | null)?.interruption === "rehydration_failed",
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Record one failed rehydration attempt, durably and countably. Best-effort by
 * construction: this is the handler for a run that already threw, so it must
 * not be able to throw in turn.
 */
function recordRehydrationFailure(runId: string, attempt: number, err: unknown): void {
  try {
    appendRuntimeEvent(runId, "run_interrupted", {
      reason: "rehydration_failed",
      interruption: "rehydration_failed",
      attempt,
      remainingAttempts: Math.max(0, MAX_REHYDRATION_ATTEMPTS - attempt),
      resumable: attempt < MAX_REHYDRATION_ATTEMPTS,
      error: err instanceof Error ? err.message : String(err),
    });
  } catch {
    /* the record is best-effort; the pass must survive losing it */
  }
}

/**
 * Give up on a run that has failed rehydration too many times.
 *
 * Terminal `failed` with its own `terminalReason` rather than a new status:
 * terminal is what "never auto-retried" MEANS here, because `getActiveRuns`
 * only returns non-terminal runs, so the next boot cannot pick it up again and
 * no loop is possible. Its open waits are orphaned first, so the dispatcher
 * cannot wake it after it goes terminal either -- both doors, not one.
 */
async function quarantineRun(runId: string, attempts: number): Promise<void> {
  try {
    for (const wait of listWaitsForRun(runId)) {
      if (wait.status === "open") markOrphaned(wait.waitId);
    }
  } catch {
    /* the transition below is the load-bearing half */
  }
  await applyTransition(runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status)) return { runAfter: current, events: [] };
    return {
      runAfter: {
        ...current,
        status: "failed",
        completedAt: new Date().toISOString(),
        terminalReason: "rehydration_quarantined",
      },
      events: [
        {
          kind: "run_interrupted",
          payload: {
            reason: "rehydration_quarantined",
            interruption: "quarantined",
            attempts,
            resumable: false,
            // The run is not coming back on its own and should not: say so to
            // whoever reads the trail, because a quarantine that looks like an
            // ordinary failure gets triaged as one.
            needsOperator: true,
          },
          triggeredBy: "runtime",
        },
      ],
    };
  });
}

/**
 * The instant this OS process began.
 *
 * The right anchor rather than a convenient one: artifacts are child processes
 * of this one, so they die exactly when it does, which makes process start the
 * instant `activeArtifacts` stopped being able to lie. It is deliberately NOT
 * the instant the gateway last booted -- an in-process restart (SIGUSR1) re-runs
 * boot inside a living process, where the artifact children and the map that
 * tracks them both survive, so there is nothing to rehydrate and the older
 * anchor correctly skips everything.
 */
export function processStartIso(): string {
  return new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString();
}

/**
 * Decide what boot owes one non-terminal run. Pure over its reads so every row
 * of the matrix is drivable from a fixture.
 *
 * The `touched_this_process` arm is load-bearing now that rehydration runs
 * after the boot window rather than inside it: the dispatcher's sweep has been
 * live for seconds by then and may legitimately have consumed a wait and
 * spawned a resume. A run whose `updatedAt` is newer than this process's start
 * is being driven by this process, and classifying it would fail a run that is
 * actively resuming. `activeArtifacts` alone does not cover it -- there is a
 * window between the transition to `running` and the spawn.
 */
export function classifyRunOnBoot(
  run: FlowRun,
  deps: { hasActiveArtifact?: (runId: string) => boolean; processStartedAt: string },
): RehydrationVerdict {
  if (TERMINAL_STATUSES.has(run.status)) return { action: "skip", reason: "terminal" };
  if (deps.hasActiveArtifact?.(run.id)) return { action: "skip", reason: "active_process" };
  if (run.updatedAt && run.updatedAt >= deps.processStartedAt) {
    return { action: "skip", reason: "touched_this_process" };
  }

  const waits = listWaitsForRun(run.id);
  if (waits.some((w) => w.status === "open")) {
    return { action: "rehydrate", reason: "open_wait" };
  }

  // The ask table, which the old reaper never read. An open ask is a durable,
  // answerable question with its own absolute deadlines; the only thing missing
  // is the correlation wait that subscribes to its answer, and re-registering
  // that is what "the subscription re-registers" means here.
  //
  // Only for a run that can actually be resumed. `resumeSpawnedArtifactRun`
  // refuses a run with no artifact snapshot, and the dispatcher CONSUMES the
  // wait before it calls resume -- so re-arming one for a run that cannot be
  // spawned would take the loud failure below and turn it into the silent
  // strand this whole module exists to end.
  const openAsk = run.artifactSnapshot
    ? listAsks({ ownerRunId: run.id, status: "open" })[0]
    : undefined;
  if (openAsk) {
    return { action: "rehydrate", reason: "open_ask", rearmAsk: openAsk.correlationId };
  }

  // A parent that is genuinely waiting on a child keeps waiting: the child's
  // own terminal transition publishes the event that wakes it.
  const liveChild = getChildRunIds(run.id).some((childId) => {
    const child = getRun(childId);
    return !!child && !TERMINAL_STATUSES.has(child.status);
  });
  if (liveChild) return { action: "rehydrate", reason: "live_child" };

  // Nothing outstanding. Was a wake consumed and lost, or was the artifact
  // genuinely mid-step? `matched` and `timed_out` are both consumed: the
  // dispatcher took the wait and no sweep will ever reopen it.
  const consumed = waits
    .filter((w) => w.status === "matched" || w.status === "timed_out")
    .sort((a, b) => String(a.resolvedAt ?? "").localeCompare(String(b.resolvedAt ?? "")))
    .pop();
  if (consumed) {
    return {
      action: "fail",
      reason: "wake_consumed",
      consumedWaitId: consumed.waitId,
      ...(consumed.resolvedAt ? { consumedAt: consumed.resolvedAt } : {}),
    };
  }
  return { action: "fail", reason: "mid_step" };
}

/**
 * Classify and settle every non-terminal run. Best-effort per run: one bad row
 * must never abort recovery of the rest, which is why each run is its own try.
 */
export async function rehydrateFlowRunsOnBoot(
  deps: RehydrationDeps = {},
): Promise<RehydrationResult> {
  const result: RehydrationResult = {
    rehydrated: [],
    failed: [],
    failedToRehydrate: [],
    quarantined: [],
    rearmedAsks: 0,
  };
  const processStartedAt = deps.processStartedAt ?? processStartIso();
  let runs: FlowRun[];
  try {
    runs = getActiveRuns();
  } catch {
    return result;
  }

  for (const run of runs) {
    // Compare-and-set on the row we classified. `getActiveRuns` took a snapshot
    // before the loop and the dispatcher is live alongside us, so a run can be
    // matched and flipped back to `running` between the read and the write --
    // and settling THAT run terminalises a live one. `applyTransition` reloads
    // under the run's lock inside the transaction, so a value that no longer
    // matches means the row moved and this verdict is stale.
    const unchanged = (current: FlowRun) => current.updatedAt === run.updatedAt;

    // ONE try around the whole per-run body, and nothing inside it may escape.
    // This is the isolation that makes a poisoned run un-loopable: whatever it
    // does -- a classification that throws, a transition that throws, a row the
    // store cannot read -- costs one counted attempt and the pass moves on. The
    // classification used to be caught separately and `continue`d SILENTLY,
    // which is the same invisible death this module exists to end, one level up.
    let attempt = 0;
    try {
      attempt = priorRehydrationFailures(run.id);
      if (attempt >= MAX_REHYDRATION_ATTEMPTS) {
        await quarantineRun(run.id, attempt);
        result.quarantined.push(run.id);
        continue;
      }

      const verdict = classifyRunOnBoot(run, {
        hasActiveArtifact: deps.hasActiveArtifact,
        processStartedAt,
      });
      if (verdict.action === "skip") continue;

      if (verdict.action === "rehydrate") {
        // The transition comes FIRST, so a re-arm is never left behind for a
        // run the write then refused: a wait created for a row that had moved
        // would be an open subscription nobody planned.
        let outcome: "applied" | "already_suspended" | "stale" = "stale";
        await applyTransition(run.id, (current) => {
          if (!unchanged(current) || TERMINAL_STATUSES.has(current.status)) {
            return { runAfter: current, events: [] };
          }
          if (current.status === "suspended") {
            outcome = "already_suspended";
            return { runAfter: current, events: [] };
          }
          outcome = "applied";
          return {
            runAfter: { ...current, status: "suspended" },
            events: [
              {
                kind: "artifact_yielded",
                payload: { reason: `rehydrated_on_boot_${verdict.reason}` },
                triggeredBy: "runtime",
              },
            ],
          };
        });
        if (outcome === "stale") continue;
        if (verdict.rearmAsk) {
          // The subscription the interrupted artifact never got to register.
          // Bounded by the ask's own hard deadline: if nobody answers, the ask
          // sweep publishes `ask.timeout` on this same correlationId and this
          // wait matches that too, so the run ends rather than hanging.
          createWait({
            runId: run.id,
            invocationId: `boot_rehydrate_${verdict.rearmAsk}`,
            matcher: { kind: "correlation", id: verdict.rearmAsk },
            timeoutMs: null,
          });
          result.rearmedAsks++;
        }
        result.rehydrated.push(run.id);
        continue;
      }

      let settled = false;
      await applyTransition(run.id, (current) => {
        if (!unchanged(current) || TERMINAL_STATUSES.has(current.status)) {
          return { runAfter: current, events: [] };
        }
        settled = true;
        return {
          runAfter: {
            ...current,
            status: "failed",
            completedAt: new Date().toISOString(),
            // Unchanged on purpose: the discrimination belongs in the event,
            // not in a persisted value other surfaces may key on.
            terminalReason: "orphaned_on_boot",
          },
          events: [
            {
              kind: "run_interrupted",
              payload: {
                reason: "orphaned_on_boot",
                interruption: verdict.reason,
                // The marker the ruling asks for: loud beats silent, and a run
                // whose wake was merely consumed is recoverable in principle
                // even though this pass does not re-deliver it.
                resumable: verdict.reason === "wake_consumed",
                ...(verdict.consumedWaitId ? { consumedWaitId: verdict.consumedWaitId } : {}),
                ...(verdict.consumedAt ? { consumedAt: verdict.consumedAt } : {}),
                statusBefore: run.status,
              },
              triggeredBy: "runtime",
            },
          ],
        };
      });
      if (settled) result.failed.push(run.id);
    } catch (err) {
      // Counted, durable, and swallowed -- in that order. Swallowing alone is
      // what let a poisoned run be retried on every boot for ever with nothing
      // to show for it; the record is what turns the next boot's attempt into
      // the last one.
      recordRehydrationFailure(run.id, attempt + 1, err);
      result.failedToRehydrate.push(run.id);
    }
  }
  return result;
}

/**
 * The boot call site. Waits for the boot window to clear, then rehydrates.
 * Never throws: a rehydration failure marks the boot degraded and the gateway
 * carries on serving.
 */
export async function scheduleFlowRunRehydrationAfterBoot(
  logger: { info: (m: string) => void; warn: (m: string) => void },
  deps: RehydrationDeps = {},
): Promise<void> {
  if (gate.scheduled || gate.done) return;
  gate.scheduled = true;
  let waited: BootWindowWait | undefined;
  try {
    waited = await (deps.waitForBootWindow ?? (() => waitForBootWindowToClear()))();
  } catch {
    waited = undefined;
  }
  if (gate.done) return;
  gate.done = true;
  try {
    const result = await rehydrateFlowRunsOnBoot(deps);
    if (
      result.rehydrated.length ||
      result.failed.length ||
      result.failedToRehydrate.length ||
      result.quarantined.length
    ) {
      const deferral = waited ? `, deferred ${waited.waitedMs}ms (${waited.reason})` : "";
      logger.info(
        `[flow-rehydrate] rehydrated=${result.rehydrated.length} failed=${result.failed.length} ` +
          `errored=${result.failedToRehydrate.length} quarantined=${result.quarantined.length} ` +
          `re-armed asks=${result.rearmedAsks}${deferral}`,
      );
    }
    if (result.quarantined.length) {
      // A quarantined run is not coming back and no retry will change that, so
      // it is a human's problem now. On the health surface for the same reason
      // the pass failure is: from outside, a tenant whose campaigns were given
      // up on looks exactly like a tenant that had none.
      markStartupDegraded({
        code: "FLOW_RUN_REHYDRATION_FAILED",
        message:
          `${result.quarantined.length} flow run(s) failed rehydration ` +
          `${MAX_REHYDRATION_ATTEMPTS} times and were quarantined; they will not be retried`,
        detail: result.quarantined.slice(0, 20),
      });
      logger.warn(
        `[flow-rehydrate] quarantined ${result.quarantined.length} run(s) after ` +
          `${MAX_REHYDRATION_ATTEMPTS} failed rehydrations: ${result.quarantined.slice(0, 20).join(", ")}`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Loud, and on the health surface: a tenant whose multi-day campaigns did
    // not come back must be able to tell that from a tenant that had none.
    markStartupDegraded({
      code: "FLOW_RUN_REHYDRATION_FAILED",
      message: `flow runs were not rehydrated after this boot: ${message}`,
    });
    logger.warn(`[flow-rehydrate] ${message}`);
  }
}
