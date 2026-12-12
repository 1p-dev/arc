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
import {
  DRIFT_NUDGE_RULE_ID,
  DRIFT_NUDGE_TEXT,
  driftBucketForSteps,
  harnessDriftNudgeText,
  isDriftNudgeDue,
  isDriftNudgeEligible,
  type HarnessDriftState,
} from "./drift.js";
import { HarnessNudgeObserver, type HarnessNudgeView } from "./observer.js";
import { normalizeSearchedRepo, type NormalizedRepo } from "./repo-signals.js";
import { dueNudge, freshLedger, harnessNudgeText, type HarnessNudgeLedger, type HarnessNudgeRuleId } from "./rules.js";

const log = createSubsystemLogger("harness-nudge");

/** Calls within which a memory search counts as the harness acting on a nudge (the plan's measure). */
export const ACTED_WITHIN_CALLS = 10;

export type HarnessNudgeId = HarnessNudgeRuleId | typeof DRIFT_NUDGE_RULE_ID;

/** One nudge to steer into a session's running turn. */
export type HarnessNudge = {
  sessionKey: string;
  rule: HarnessNudgeId;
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
  /** Whether this session belongs to an arc (for the periodic drift reminder); omitted means not in an arc. */
  isInArc?: (sessionKey: string) => boolean | Promise<boolean>;
  /** Persisted drift progress to resume from on the first update (`context-fill.ts`). */
  initialDrift?: () => HarnessDriftState;
  /** Persists updated drift progress (`flush: true` when a drift nudge fires, `false` when buffered for turn end). */
  persistDrift?: (state: HarnessDriftState, options: { flush: boolean }) => void;
  /**
   * Lazy fallback to `#1265`'s server-side `SessionEntry.searchedRepos`, called only at a seam when R2 is due in
   * generation 0 or after a real memory search in the current generation (covers resumed sessions, automatic
   * searches reaching `1p-dev/arc`, Fold-ref `sources` searches, and adapters that omit `rawInput`).
   */
  readSearchedRepos?: () => readonly string[];
  /**
   * Identity-only list of connected repository memory spaces (`owner/repo`) for resolving bare path names
   * (`arc` -> `1p-dev/arc`) at an R2 seam. Called only off `heard()` (at a seam when a bare repo is pending),
   * never marks any repo searched, and a failure falls back to bare-name behaviour.
   */
  readConnectedRepos?: () => readonly string[] | Promise<readonly string[]>;
};

/** Short TTL for caching connected repository memory-space names off `heard()`. */
export const CONNECTED_REPOS_CACHE_TTL_MS = 60_000;

/**
 * Wraps a connected-repository reader with a short TTL cache and in-flight coalescing.
 * Failures are never cached so a transient registry error falls back cleanly and retries on a later seam.
 */
export function createCachedConnectedReposReader(
  read: () => readonly string[] | Promise<readonly string[]>,
  options?: { ttlMs?: number; now?: () => number },
): () => Promise<readonly string[]> {
  const ttlMs = options?.ttlMs ?? CONNECTED_REPOS_CACHE_TTL_MS;
  const now = options?.now ?? Date.now;
  let cached: { value: readonly string[]; expiresAt: number } | undefined;
  let inFlight: Promise<readonly string[]> | undefined;
  return async () => {
    const currentNow = now();
    if (cached && currentNow < cached.expiresAt) {
      return cached.value;
    }
    if (inFlight) {
      return await inFlight;
    }
    const pending = Promise.resolve()
      .then(() => read())
      .then((value) => {
        const snapshot = [...value];
        cached = { value: snapshot, expiresAt: now() + ttlMs };
        return snapshot;
      })
      .finally(() => {
        if (inFlight === pending) {
          inFlight = undefined;
        }
      });
    inFlight = pending;
    return await pending;
  };
}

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
  /** Separate drift reminder state: highest 200-step bucket already nudged, never reset by jobs or memory searches. */
  private driftBucket = 0;
  private driftHydrated = false;
  /** Cached eligibility for the drift reminder (`true` sticks; `false` is rechecked on the next job). */
  private arcEligible: boolean | undefined;
  private sending = false;
  private stopped = false;
  /** A delivered memory nudge waiting to see whether a memory search follows. */
  private watch: { rule: HarnessNudgeRuleId; fromCalls: number } | undefined;

  constructor(
    private readonly sessionKey: string,
    private readonly definition: Pick<HarnessDefinition, "id" | "acp">,
    private readonly deps: HarnessNudgesDeps,
  ) {
    this.observer = new HarnessNudgeObserver(definition);
  }

  private ensureDriftHydrated(): void {
    if (this.driftHydrated) {
      return;
    }
    this.driftHydrated = true;
    const initial = this.deps.initialDrift?.();
    if (!initial) {
      return;
    }
    this.observer.hydrateSteps(initial.steps);
    if (Number.isFinite(initial.bucket) && initial.bucket > 0) {
      this.driftBucket = Math.round(initial.bucket);
    }
  }

  /** Takes one ACP session update the session heard. */
  heard(update: unknown): void {
    this.ensureDriftHydrated();
    this.observer.heard(update);
    this.checkActed();
  }

  /** One of Arc's turns started from a prompt: a new job, so R1's count starts again; drift steps keep counting. */
  jobStarted(): void {
    this.ledger = freshLedger(this.ledger);
    this.observer.turnEnded();
    if (this.arcEligible === false) {
      this.arcEligible = undefined;
    }
  }

  /** Arc's turn ended: closes any open reply segment and hands cumulative drift progress to the fill recorder. */
  turnEnded(): void {
    this.observer.turnEnded();
    if (this.driftHydrated && this.observer.view.steps > 0) {
      this.deps.persistDrift?.({ steps: this.observer.view.steps, bucket: this.driftBucket }, { flush: false });
    }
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

  private hasDueCandidate(): boolean {
    const view = this.observer.view;
    if (dueNudge(view, this.ledger, this.definition)) {
      return true;
    }
    return (
      this.arcEligible !== false &&
      isDriftNudgeEligible(this.sessionKey, Boolean(this.deps.isInArc)) &&
      isDriftNudgeDue(view.steps, this.driftBucket)
    );
  }

  private async checkArcEligible(): Promise<boolean> {
    if (!isDriftNudgeEligible(this.sessionKey, true)) {
      this.arcEligible = false;
      return false;
    }
    if (this.arcEligible !== undefined) {
      return this.arcEligible;
    }
    if (!this.deps.isInArc) {
      this.arcEligible = false;
      return false;
    }
    try {
      this.arcEligible = isDriftNudgeEligible(this.sessionKey, Boolean(await this.deps.isInArc(this.sessionKey)));
    } catch (error) {
      log.warn(
        `evt=harness-nudge-arc-check-failed session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
      return false;
    }
    return this.arcEligible;
  }

  /** A seam in Arc's running turn: sends the nudge due now, if any. Resolves once it was tried. */
  async atSeam(): Promise<void> {
    if (this.sending || this.stopped || !this.hasDueCandidate()) {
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
    if (this.deps.callsInFlight() > 0) {
      return;
    }
    let currentView: HarnessNudgeView = view;
    let rule = dueNudge(currentView, this.ledger, this.definition);
    if (rule?.id === "R2") {
      let readStoreForSearch = false;
      if ((currentView.generation === 0 || currentView.searchedInGeneration) && this.deps.readSearchedRepos) {
        readStoreForSearch = true;
        try {
          const stored = this.deps.readSearchedRepos();
          if (stored.length > 0) {
            this.observer.absorbSearchedRepos(stored);
            currentView = this.observer.view;
            rule = dueNudge(currentView, this.ledger, this.definition);
          }
        } catch (error) {
          log.warn(
            `evt=harness-nudge-searched-repos-read-failed session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
          );
        }
      }
      let connectedRepos: readonly NormalizedRepo[] | undefined;
      if (rule?.id === "R2" && this.deps.readConnectedRepos) {
        try {
          const connected = await this.deps.readConnectedRepos();
          if (connected.length > 0) {
            this.observer.absorbKnownRepos(connected);
          }
          connectedRepos = connected
            .map((raw) => normalizeSearchedRepo(raw))
            .filter((repo): repo is NormalizedRepo => repo !== null);
          currentView = { ...this.observer.view, connectedRepos };
          rule = dueNudge(currentView, this.ledger, this.definition);
        } catch (error) {
          log.warn(
            `evt=harness-nudge-connected-repos-read-failed session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
          );
        }
      }
      if (rule?.id === "R2" && this.observer.hasRawBareUnsearchedRepos()) {
        // Identity-only fallback for a bare post-compaction path when connected repos did not resolve it
        // (e.g. after a restart or a transient registry error): never marks any repo searched.
        if (!readStoreForSearch && this.deps.readSearchedRepos && this.observer.hasUnresolvedBareUnsearchedRepos()) {
          try {
            const stored = this.deps.readSearchedRepos();
            if (stored.length > 0) {
              this.observer.absorbKnownRepos(stored);
              currentView =
                connectedRepos !== undefined ? { ...this.observer.view, connectedRepos } : this.observer.view;
              rule = dueNudge(currentView, this.ledger, this.definition);
            }
          } catch (error) {
            log.warn(
              `evt=harness-nudge-searched-repos-read-failed session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
            );
          }
        }
      }
      if (this.deps.callsInFlight() > 0) {
        return;
      }
    }
    if (rule) {
      await this.sendMemoryRule(rule, currentView);
      return;
    }
    // Separate from memory/compaction nudges (Frank, 2 Dec 2026): only runs when no memory/compaction rule fired on
    // this seam, so the two never share a message or a moment.
    if (!isDriftNudgeDue(view.steps, this.driftBucket)) {
      return;
    }
    if (!(await this.checkArcEligible()) || this.deps.callsInFlight() > 0) {
      return;
    }
    await this.sendDriftNudge();
  }

  private async sendMemoryRule(
    rule: NonNullable<ReturnType<typeof dueNudge>>,
    view: HarnessNudgeObserver["view"],
  ): Promise<void> {
    let outcome: AcpSteerOutcome = "failed";
    try {
      outcome = await this.deps.deliver({
        sessionKey: this.sessionKey,
        rule: rule.id,
        harnessText: harnessNudgeText(rule, view, this.ledger),
        chatText: rule.text(view, this.ledger),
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

  private async sendDriftNudge(): Promise<void> {
    const steps = this.observer.view.steps;
    const bucket = driftBucketForSteps(steps);
    let outcome: AcpSteerOutcome = "failed";
    try {
      outcome = await this.deps.deliver({
        sessionKey: this.sessionKey,
        rule: DRIFT_NUDGE_RULE_ID,
        harnessText: harnessDriftNudgeText(),
        chatText: DRIFT_NUDGE_TEXT,
      });
    } catch (error) {
      log.warn(
        `evt=harness-nudge-failed rule=${DRIFT_NUDGE_RULE_ID} session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
    log.info(
      `evt=harness-nudge rule=${DRIFT_NUDGE_RULE_ID} session=${this.sessionKey} harness=${this.definition.id} delivered=${outcome} steps=${steps}`,
    );
    if (outcome === "unsupported") {
      this.stopped = true;
      return;
    }
    if (outcome === "no-turn") {
      return;
    }
    this.driftBucket = bucket;
    this.deps.persistDrift?.({ steps, bucket: this.driftBucket }, { flush: true });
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
