/**
 * Arc's runtime memory nudges for one coding harness session (memory-nudge step C, Websites
 * `arc/work/memory-nudge/plan.md`; Frank's shape, 27 Nov 2026: one central system, each harness's definition saying
 * what it can do, delivery by the harness's own steer). The live session feeds it every update it hears and tells it
 * when one of Arc's turns starts and when a seam comes (a tool call ended and none is running, inside one of Arc's
 * turns); at a seam the engine asks the rule table (`rules.ts`) and hands a due nudge to `deliver`, which steers it
 * into the running turn (`deliver.ts`). Never stop-and-resume (Frank, 28 Nov 2026): a harness that cannot steer is not
 * nudged mid-turn.
 *
 * One nudge at a time, a short settle after the seam first. A nudge the turn took is written in the ledger; one that
 * found no turn, or a call running when the steer would have been written, waits for the next seam; one the harness
 * cannot steer stops the nudges for the session; a failed one counts as sent, so a broken steer is not retried at
 * every seam. Each attempt logs `evt=harness-nudge rule=… delivered=…`, and a delivered one
 * `evt=harness-nudge-acted rule=… acted=yes|no calls=…` once a memory search follows within `ACTED_WITHIN_CALLS`
 * calls or that many pass. The log carries counts, never the text.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AcpSteerOutcome } from "../runtime/types.js";
import { HarnessNudgeObserver } from "./observer.js";
import { dueNudge, freshLedger, harnessNudgeText, type HarnessNudgeLedger, type HarnessNudgeRuleId } from "./rules.js";

const log = createSubsystemLogger("harness-nudge");

/** Calls within which a memory search counts as the harness acting on a nudge (the plan's measure). */
export const ACTED_WITHIN_CALLS = 10;

/** One nudge to steer into a session's running turn. */
export type HarnessNudge = {
  sessionKey: string;
  rule: HarnessNudgeRuleId;
  /** What the harness reads: the text under Arc's notice tag. */
  harnessText: string;
  /** What its chat shows: the same text, the tag left to the notice strip. */
  chatText: string;
};

export type HarnessNudgeDeliver = (nudge: HarnessNudge) => Promise<AcpSteerOutcome>;

export type HarnessNudgesDeps = {
  /**
   * Steers the nudge into the running turn. It must answer `no-turn`, and send nothing, when a tool call of the turn
   * runs at the moment it would write the steer (the live session holds it to that), so a nudge never cuts a call.
   */
  deliver: HarnessNudgeDeliver;
  /** How many tool calls of Arc's running turn are still running, read just before sending. */
  callsInFlight: () => number;
  /** The pause between a seam and the send; `SETTLE_MS` by default, none in a test. */
  settle?: () => Promise<void>;
};

/** How long a seam waits for a call the harness may have started right after it. */
export const SETTLE_MS = 250;

function settleBriefly(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
}

/** A tool call ending (`completed` or `failed`). */
function endsToolCall(update: unknown): boolean {
  if (typeof update !== "object" || update === null) {
    return false;
  }
  const fields = update as Record<string, unknown>;
  return fields.sessionUpdate === "tool_call_update" && (fields.status === "completed" || fields.status === "failed");
}

export class HarnessNudges {
  private readonly observer: HarnessNudgeObserver;
  private ledger: HarnessNudgeLedger = freshLedger();
  private sending = false;
  private stopped = false;
  /** A delivered nudge waiting to see whether a memory search follows. */
  private watch: { rule: HarnessNudgeRuleId; fromCalls: number } | undefined;

  constructor(
    private readonly sessionKey: string,
    private readonly definition: Pick<HarnessDefinition, "id" | "acp">,
    private readonly deps: HarnessNudgesDeps,
  ) {
    this.observer = new HarnessNudgeObserver(definition);
  }

  /** Takes one ACP session update the session heard. */
  heard(update: unknown): void {
    this.observer.heard(update);
    this.checkActed();
  }

  /** One of Arc's turns started from a prompt: a new job, so R1's count starts again. */
  jobStarted(): void {
    this.ledger = freshLedger(this.ledger);
  }

  /**
   * An update of Arc's running turn, once the turn's own count of running calls has taken it: a call ending
   * (`completed` or `failed`) with none left running is a seam, and the nudge due then is sent. Errors are logged here,
   * never thrown into the session's listener.
   */
  turnHeard(update: unknown, callsRunning: number): void {
    if (callsRunning > 0 || !endsToolCall(update)) {
      return;
    }
    this.atSeam().catch((error: unknown) => {
      log.warn(
        `evt=harness-nudge-failed session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    });
  }

  /** A seam in Arc's running turn: sends the nudge due now, if any. Resolves once it was tried. */
  async atSeam(): Promise<void> {
    if (this.sending || this.stopped || !dueNudge(this.observer.view, this.ledger, this.definition)) {
      return;
    }
    this.sending = true;
    try {
      await this.send();
    } finally {
      this.sending = false;
    }
  }

  private async send(): Promise<void> {
    // A call the harness started just after the seam may still be on its way: give it a moment to arrive. The steer
    // itself refuses while one runs (`deliver`'s contract, `live-session.ts`), so a call that arrives later still is
    // never cut; this only spares that refusal.
    await (this.deps.settle ?? settleBriefly)();
    const view = this.observer.view;
    const rule = dueNudge(view, this.ledger, this.definition);
    if (!rule || this.deps.callsInFlight() > 0) {
      return;
    }
    let outcome: AcpSteerOutcome = "failed";
    try {
      outcome = await this.deps.deliver({
        sessionKey: this.sessionKey,
        rule: rule.id,
        harnessText: harnessNudgeText(rule, view),
        chatText: rule.text(view),
      });
    } catch (error) {
      log.warn(
        `evt=harness-nudge-failed rule=${rule.id} session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
    log.info(
      `evt=harness-nudge rule=${rule.id} session=${this.sessionKey} harness=${this.definition.id} delivered=${outcome} ` +
        `calls=${view.callsSinceSearch} used=${view.used ?? "unknown"} size=${view.size ?? "unknown"}`,
    );
    if (outcome === "unsupported") {
      this.stopped = true;
      return;
    }
    if (outcome === "no-turn") {
      return;
    }
    this.ledger = rule.sent(view, this.ledger);
    if (outcome === "injected") {
      this.observer.takeSearched();
      this.watch = { rule: rule.id, fromCalls: view.calls };
    }
  }

  private checkActed(): void {
    if (!this.watch) {
      return;
    }
    const calls = this.observer.view.calls - this.watch.fromCalls;
    const acted = this.observer.takeSearched();
    if (!acted && calls < ACTED_WITHIN_CALLS) {
      return;
    }
    log.info(
      `evt=harness-nudge-acted rule=${this.watch.rule} session=${this.sessionKey} acted=${acted ? "yes" : "no"} calls=${calls}`,
    );
    this.watch = undefined;
  }
}
