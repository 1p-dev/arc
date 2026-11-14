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
 * failures over real HTTP through the `player-one-test-harness` server. That means a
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
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { consultDispatchFault } from "../../canon/provider-result.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearAllFaults, installDispatchFaultHook, setFault } from "../../faults/injection-store.js";
import { loadAuthProfileStoreForRuntime, saveAuthProfileStore, type AuthProfileStore } from "../auth-profiles.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { resolveAuthStorePath } from "../auth-profiles/paths.js";
import { FailoverError } from "../failover-error.js";
import { runWithModelFallback } from "../model-fallback.js";
import { flushRouterCaches } from "../routing/router.js";
import { setModelSwitch } from "../routing/store.js";
import type { TestHarnessStep } from "../test-harness/scenario.js";
import {
  makeModelFallbackCfg,
  resetModelFallbackFixture,
  seedRoutingDefaultChain,
} from "../test-helpers/model-fallback-config-fixture.js";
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

function readStoreBytes(agentDir: string): Buffer | null {
  // Resolve through the system's own resolver rather than guessing at files in
  // the agent directory. Under the single-store default the agentDir is IGNORED
  // by path resolution and everything lands on one canonical HOME-relative
  // path; guessing at the directory is how this function returned null while
  // the store sat happily elsewhere.
  try {
    return fs.readFileSync(resolveAuthStorePath(agentDir));
  } catch {
    return null;
  }
}

function key(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function splitCandidate(candidate: string): { provider: string; model: string } {
  const at = candidate.indexOf("/");
  if (at < 0) {
    throw new Error(`whole-flow: candidate "${candidate}" must be provider/model`);
  }
  return { provider: candidate.slice(0, at), model: candidate.slice(at + 1) };
}

/**
 * Turn a scenario's arranged profiles into an auth store on disk.
 *
 * Shapes only the fields that drive selection and rotation today. When W3's
 * reason-policy table lands, several of these become derived and this narrows.
 */
function buildAuthStore(scenario: WholeFlowScenario): AuthProfileStore | null {
  if (!scenario.profiles?.length) {
    return null;
  }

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
  if (!steps?.length) {
    return { ok: true };
  }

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
  const outcomeInjections = (scenario.inject ?? []).filter((entry) => entry.class === "outcome");
  const predicateInjections = (scenario.inject ?? []).filter((entry) => entry.class === "predicate");
  if (predicateInjections.length > 0) {
    // Class P is the unwired half: predicates project into the availability
    // verdict at selection, and that wiring has not landed. Class O is live --
    // see below -- so the refusal is now per-class, not blanket.
    throw new Error(
      `whole-flow: scenario "${scenario.name}" injects predicate states, which take effect ` +
        `at selection via the availability verdict -- not wired yet. Outcome (class O) ` +
        `injection is live; split the scenario if half of it can run.`,
    );
  }
  const accountOutcomes = outcomeInjections.filter((entry) => entry.entity.kind === "account");
  if (accountOutcomes.length > 0) {
    // The stub run callback passes no profileId -- it has no profile binding,
    // that is the real runner's job -- so an account-entity fault can never
    // fire on this path. Letting it through produced a literal vacuous pass:
    // the fault sat in the store, nothing consulted it, and the scenario went
    // green on default behaviour. Account-level injection is proven on the
    // rotation path (injector-rotation.test.ts); here it is refused.
    throw new Error(
      `whole-flow: scenario "${scenario.name}" injects an account-entity outcome, which cannot ` +
        `fire on the stubbed runner path (no profile binding). Drive the rotation path instead.`,
    );
  }
  if (outcomeInjections.length > 0) {
    // Class O is live end to end (W4 wiring 1 + 2b). In-process, the hook must
    // be installed by us -- the runtime installs it lazily and a test IS the
    // drill surface; setFault alone arranges nothing (learned the hard way in
    // injector-rotation.test.ts).
    installDispatchFaultHook();
    for (const entry of outcomeInjections) {
      const record = setFault({
        entity: entry.entity,
        state: entry.reason,
        reason: `whole-flow scenario: ${scenario.name}`,
      });
      // The three-state mask check, consumed as designed: "masked" means the
      // arrangement provably cannot take effect (a durable operator disable
      // already owns the entity), which is the vacuous-pass class -- refuse.
      // "unknown" means nobody can answer for this entity kind yet; that is
      // honest absence of a prober, not a mask, so the scenario proceeds and
      // its own assertions decide.
      if (record.maskCheck.status === "masked") {
        throw new Error(
          `whole-flow: scenario "${scenario.name}" injected a fault on ` +
            `${JSON.stringify(entry.entity)} but it is MASKED by ${record.maskCheck.by} -- ` +
            `the arrangement cannot take effect, so a green result would be vacuous.`,
        );
      }
    }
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

  // A throwaway agent directory per scenario -- with an honest account of what
  // it does and does not buy. Under the single-store DEFAULT, path resolution
  // ignores agentDir entirely and every agent's store is one canonical
  // HOME-relative file; what actually isolates tests from a developer's real
  // store is the fake HOME installed by test/setup.ts (`withIsolatedTestHome`)
  // before any runtime module loads. The directory still matters when
  // single-store is explicitly opted out, and costs nothing otherwise.
  //
  // The corollary is that all scenarios in a process SHARE that canonical
  // store, so every scenario must write one -- a scenario with no profiles
  // writes an empty store rather than skipping the save, or it silently
  // inherits whatever the previous scenario arranged. That inheritance is the
  // arranged-but-unreached class again, from the other side: state nobody
  // declared, taking effect invisibly.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "whole-flow-agent-"));

  const store =
    buildAuthStore(scenario) ?? ({ version: AUTH_STORE_VERSION, profiles: {} } as unknown as AuthProfileStore);
  saveAuthProfileStore(store, agentDir);

  // For scenarios asserting the shadow-write rail: the on-disk store as
  // arranged, byte for byte, before the flow touches anything.
  const storeBytesBefore = readStoreBytes(agentDir);

  const cfg: PlayerOneConfig = makeModelFallbackCfg();
  // The scenarios route on the test harness, which is never used by itself (canon/fixture-providers.ts): the operator
  // allows each of its models in the route, as they turn one on, so the fallbacks the walk must reach stay in it.
  // After the cfg, which seeds a fresh routing store.
  for (const ref of scenario.route) {
    if (isFixtureProvider(ref.split("/")[0] ?? "")) {
      setModelSwitch("chat", ref, "always");
    }
  }
  flushRouterCaches();
  const primary = splitCandidate(scenario.route[0]);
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
        // The stub stands in for the runner, and the runner's contract now
        // includes consulting the fault seam at its request boundary
        // (pi-embedded-runner attempt.ts, W4 wiring 2b). Consuming the same
        // exported canon function keeps the stub a faithful miniature: a
        // provider- or model-entity class-O fault throws the marked synthetic
        // error here and walks the REAL classification path from that point.
        // No profileId is passed -- the stub has no profile binding, so
        // account-entity faults deliberately cannot fire on this path; they
        // need the real runner (proven instead on the rotation path in
        // injector-rotation.test.ts).
        const fault = consultDispatchFault({ provider, modelId: model });
        if (fault) {
          // The real boundary does one more thing after the consult: the
          // runner converts the seam's assessment into its typed failure
          // before the fallback layer sees it. Throwing the raw marked error
          // under-classifies -- the generic chain happened to read the
          // synthetic `overloaded` (status-shaped) but returned null for
          // `auth`, which surfaced as reason=- on the decision line. The stub
          // performs the same conversion the runner does, so every injected
          // verdict reaches the walk as itself.
          const message = fault.error instanceof Error ? fault.error.message : String(fault.error);
          if (fault.assessment.verdict === "ok") {
            // A fault whose assessment says "ok" is a contradiction the type
            // permits and the store forbids (outcome faults carry a non-null
            // reasonVerdict). If it ever happens, something upstream broke.
            throw new Error(`whole-flow: dispatch fault for ${provider}/${model} carried verdict "ok"`);
          }
          throw new FailoverError(message, {
            reason: fault.assessment.verdict,
            provider,
            model,
          });
        }
        const outcome = outcomeForCandidate(scenario.wire?.[candidate]);
        if (!outcome.ok) {
          throw outcome.error;
        }
        servedBy = candidate;
        return "served";
      },
    });
  } catch (caught) {
    error = caught as ScenarioOutcome["error"];
    servedBy = null;
  } finally {
    capture.stop();
    // TTL would clear them eventually; scenarios must not share faults at all.
    if (outcomeInjections.length > 0) {
      clearAllFaults();
    }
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
  const arrangedButUnreached = Object.keys(scenario.wire ?? {}).filter((candidate) => !attempted.includes(candidate));
  if (arrangedButUnreached.length > 0) {
    throw new Error(
      `whole-flow: scenario "${scenario.name}" arranged wire behaviour for ` +
        `${arrangedButUnreached.join(", ")}, which the walk never reached. ` +
        `The arrangement had no effect, so a green result here would be vacuous. ` +
        `Attempted: ${attempted.join(", ") || "(nothing)"}.`,
    );
  }

  if (scenario.expectStoreUnchanged) {
    // The shadow-write rail as a test (fault-injection-spec section 9): after
    // the flow ran the full classification and rotation path, the on-disk
    // store must be BYTE-identical -- no persisted cooldown, no refresh state,
    // nothing. Compared as bytes rather than as parsed shape, because "parses
    // to the same object" would wave through exactly the class of stray write
    // the rail exists to forbid.
    const after = readStoreBytes(agentDir);
    if (storeBytesBefore === null || after === null) {
      throw new Error(
        `whole-flow: scenario "${scenario.name}" asserts expectStoreUnchanged but the store ` +
          `could not be read ${storeBytesBefore === null ? "before" : "after"} the flow.`,
      );
    }
    if (!storeBytesBefore.equals(after)) {
      throw new Error(
        `whole-flow: scenario "${scenario.name}" expected the on-disk auth store to stay ` +
          `byte-identical across the flow, and it changed (${storeBytesBefore.length} -> ` +
          `${after.length} bytes). Something on the dispatch path persisted state.`,
      );
    }
  }

  let profilesAfter: AuthProfileStore | null = null;
  try {
    profilesAfter = loadAuthProfileStoreForRuntime(agentDir, { readOnly: true });
  } catch {
    profilesAfter = null;
  }

  return { servedBy, decisions: capture.decisions, attempted, error, profilesAfter };
}
