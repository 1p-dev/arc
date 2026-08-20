/**
 * The whole-flow scenario runner (PLAN.md W6).
 *
 * Arranges the world a scenario describes, drives one real flow through
 * `runWithModelFallback`, and returns what came out. Assertions live in the
 * test file; this module does not assert, so that a scenario can be run for
 * observation ("what does the platform do today?") as well as for verification.
 *
 * Fidelity, stated plainly because it bounds what a green run proves:
 *
 * This runner drives the flow through the `run` callback, raising errors shaped
 * the way providers raise them (status and code on the error), so the platform's
 * own classification decides the reason. What it does NOT do yet is carry those
 * failures over real HTTP through the `easy-test-harness` server. That means a
 * green scenario proves route resolution, candidate walk, profile selection,
 * classification, fallback decision and served result, but does not prove the
 * transport layer beneath them.
 *
 * The `wire` field is typed as harness steps rather than as a runner-local
 * shape precisely so that gap can close without touching a single scenario:
 * when the harness path lands, the same declarations drive it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadAuthProfileStoreForRuntime,
  saveAuthProfileStore,
  type AuthProfileStore,
} from "../auth-profiles.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { runWithModelFallback } from "../model-fallback.js";
import {
  makeModelFallbackCfg,
  resetModelFallbackFixture,
  seedRoutingDefaultChain,
} from "../test-helpers/model-fallback-config-fixture.js";
import type { TestHarnessStep } from "../test-harness/scenario.js";
import { captureDecisions, type CapturedDecision } from "./decisions.js";
import type { WholeFlowScenario } from "./scenario.js";

export interface ScenarioOutcome {
  /** `provider/model` that served, or null when the flow failed outright. */
  servedBy: string | null;
  /** The candidate walk, in the order it happened. */
  decisions: CapturedDecision[];
  /** Every candidate the run callback was actually invoked for, in order. */
  attempted: string[];
  /** The error that ended the flow, when it ended in one. */
  error: (Error & { reason?: string; status?: number; code?: string }) | null;
  /**
   * The auth store as it stands AFTER the flow, read back from the scenario's
   * own throwaway agent directory.
   *
   * Some behaviour is only visible here rather than in the walk. The clearest
   * case is the cooldown sweep: `clearExpiredCooldowns` runs as a side effect of
   * every order resolution and, once a window has expired, resets `errorCount`
   * and drops `failureCounts` -- the circuit breaker going half-open. A scenario
   * that only watched the walk would see the profile serve and conclude all was
   * well, while a mis-timed maintenance trigger left the backoff ladder starting
   * at the wrong rung.
   */
  profilesAfter: AuthProfileStore | null;
}

/** A provider-shaped failure: the error a real SDK raises, not a pre-classified one. */
class ProviderShapedError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "ProviderShapedError";
    this.status = status;
    this.code = code;
  }
}

function key(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function splitCandidate(candidate: string): { provider: string; model: string } {
  const at = candidate.indexOf("/");
  if (at < 0) throw new Error(`whole-flow: candidate "${candidate}" must be provider/model`);
  return { provider: candidate.slice(0, at), model: candidate.slice(at + 1) };
}

/**
 * Turn a scenario's arranged profiles into an auth store on disk.
 *
 * Shapes only the fields that drive selection and rotation today. When W3's
 * reason-policy table lands, several of these become derived and this narrows.
 */
function buildAuthStore(scenario: WholeFlowScenario): AuthProfileStore | null {
  if (!scenario.profiles?.length) return null;

  const profiles: Record<string, unknown> = {};
  const order: Record<string, string[]> = {};
  const usageStats: Record<string, unknown> = {};

  for (const profile of scenario.profiles) {
    profiles[profile.id] = { provider: profile.provider, type: profile.type };
    (order[profile.provider] ??= []).push(profile.id);
    if (profile.usage) {
      usageStats[profile.id] = {
        errorCount: profile.usage.errorCount ?? 0,
        lastUsed: profile.usage.lastUsedMs,
        lastFailureAt: profile.usage.lastFailureAtMs,
        usageCooldownUntil: profile.usage.cooldownUntilMs,
        failureCounts: profile.usage.failureCounts,
      };
    }
  }

  return { version: AUTH_STORE_VERSION, profiles, order, usageStats } as unknown as AuthProfileStore;
}

/**
 * Reduce a candidate's wire steps to what the run callback should do.
 *
 * Only the steps that mean something at this layer are honoured. `stall` and
 * `disconnect` are transport behaviours with no faithful equivalent here, so
 * they are refused rather than silently approximated into a plain failure: a
 * scenario that thinks it is testing a mid-stream disconnect and is actually
 * testing an immediate error is worse than one that will not run.
 */
function outcomeForCandidate(steps: TestHarnessStep[] | undefined): { ok: true } | { ok: false; error: Error } {
  if (!steps?.length) return { ok: true };

  for (const step of steps) {
    if (step.type === "fail") {
      const status = step.status ?? 500;
      const message = step.message ?? `test-harness failure (status ${status})`;
      return { ok: false, error: new ProviderShapedError(message, status, step.mode) };
    }
    if (step.type === "stall" || step.type === "disconnect" || step.type === "cooldown") {
      throw new Error(
        `whole-flow: wire step "${step.type}" needs the harness transport, which this runner does not drive yet. ` +
          `Remove it or wait for the harness path.`,
      );
    }
  }
  return { ok: true };
}

export async function runScenario(scenario: WholeFlowScenario): Promise<ScenarioOutcome> {
  if (scenario.inject?.length) {
    throw new Error(
      `whole-flow: scenario "${scenario.name}" uses inject, which needs W5 (fault injection). ` +
        `The field is defined so scenarios can be written now; the machinery is not built. ` +
        `See PLAN.md 3.4.`,
    );
  }
  if (scenario.route.length === 0) {
    throw new Error(`whole-flow: scenario "${scenario.name}" has an empty route`);
  }

  // Capture BEFORE arranging. Arrangement can log, and logging is what creates
  // and caches the logger; a transport registered after that point can miss the
  // records emitted by the run that follows. Registering first also means the
  // logger is built with the transport already attached, which removes an
  // ordering hazard that only shows up when scenarios run in sequence rather
  // than alone -- the first scenario passed and later ones captured nothing.
  const capture = captureDecisions();

  resetModelFallbackFixture();
  seedRoutingDefaultChain(scenario.route);

  // Every scenario gets its own throwaway agent directory. Without one,
  // `saveAuthProfileStore` writes to the resolved default location, which on a
  // developer machine is a real auth store: the scenario would both scribble on
  // real credentials and fail to arrange anything the flow actually reads.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "whole-flow-agent-"));

  const store = buildAuthStore(scenario);
  if (store) saveAuthProfileStore(store, agentDir);

  const cfg: OpenClawConfig = makeModelFallbackCfg();
  const primary = splitCandidate(scenario.route[0]!);
  const fallbacks = scenario.route.slice(1);

  const attempted: string[] = [];

  let servedBy: string | null = null;
  let error: ScenarioOutcome["error"] = null;

  try {
    await runWithModelFallback<string>({
      cfg,
      provider: primary.provider,
      model: primary.model,
      agentDir,
      fallbacksOverride: fallbacks,
      run: async (provider: string, model: string) => {
        const candidate = key(provider, model);
        attempted.push(candidate);
        const outcome = outcomeForCandidate(scenario.wire?.[candidate]);
        if (!outcome.ok) throw outcome.error;
        servedBy = candidate;
        return "served";
      },
    });
  } catch (caught) {
    error = caught as ScenarioOutcome["error"];
    servedBy = null;
  } finally {
    capture.stop();
  }

  // Standing guard against the vacuous pass.
  //
  // An arrangement that never took effect proves nothing, and it proves nothing
  // QUIETLY: the scenario runs, the assertions it does make hold, and the bar is
  // green. If a scenario arranges wire behaviour for a candidate the walk never
  // reached, the most likely readings are that the route is wrong, that an
  // earlier candidate short-circuited, or that the scenario has been edited into
  // meaninglessness. All three should be loud.
  //
  // This is the same class {0c7} names for the injector's coexistence rules: a
  // `faults.set` over an already-disabled account reports MASKED, and a scenario
  // that exercised a masked fault must fail rather than pass vacuously. When W5
  // lands, masked injections join this guard rather than getting their own.
  const arrangedButUnreached = Object.keys(scenario.wire ?? {}).filter(
    (candidate) => !attempted.includes(candidate),
  );
  if (arrangedButUnreached.length > 0) {
    throw new Error(
      `whole-flow: scenario "${scenario.name}" arranged wire behaviour for ` +
        `${arrangedButUnreached.join(", ")}, which the walk never reached. ` +
        `The arrangement had no effect, so a green result here would be vacuous. ` +
        `Attempted: ${attempted.join(", ") || "(nothing)"}.`,
    );
  }

  let profilesAfter: AuthProfileStore | null = null;
  if (store) {
    try {
      profilesAfter = loadAuthProfileStoreForRuntime(agentDir, { readOnly: true });
    } catch {
      profilesAfter = null;
    }
  }

  return { servedBy, decisions: capture.decisions, attempted, error, profilesAfter };
}
