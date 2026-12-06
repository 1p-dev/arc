/**
 * Combination scenarios (operator directive, 2026-08-20): the whole fallback
 * flow AND what is reported about it, asserted together. Group A pins the
 * #496 family -- the tone doctrine that operator intent reads calm and
 * breakage reads broken -- by composing three levels in one test:
 *
 *   route compile (resolveRoute: who was dropped, and why)
 *     -> the flow (runWithModelFallback over the compiled route: who served)
 *     -> the reported story (drop-reason vocabulary: cause and tone family)
 *
 * The composition mirrors production: the route compile feeds the fallback
 * walk its primary and fallbacks, exactly as an agent turn does. Nothing here
 * bypasses the compile the way the routing scenarios' fallbacksOverride does.
 *
 * Vocabulary rule: this file imports {455}'s drop-reason exports and asserts
 * RELATIONSHIPS (cause classification; the two tone families render
 * differently), never string literals. Exact wording belongs to their own
 * tests; a wording change must not break this suite, while a missing reason
 * or a collapsed tone split must.
 *
 * Coverage note per the coordinator's B-group ruling: route changes here go
 * through the store's exported write path (`setModelIgnored`,
 * `writeRoutingTable`) -- the same functions the routing RPC wraps
 * (server-methods/routing.ts calls setModelIgnored and emits an event). The
 * transport layer above them is not exercised in-process; that is one level
 * below the RPC, recorded here as the known gap.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { setLoggerOverride } from "../../logging/logger.js";
import { MODEL_FIT_DOWNSIZE_MARGIN } from "../../sessions/model-fit-check.js";
import { collectModelAvailabilityAnnotations } from "../availability-annotation.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../context-cache.js";
import { runWithModelFallback } from "../model-fallback.js";
import { formatRouteDropReason, routeDropCause } from "../routing/drop-reason.js";
import { markRouteModelUnavailable, resolveRoute } from "../routing/router.js";
import { setModelIgnored, setModelSwitch, writeRoutingTable } from "../routing/store.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "../test-helpers/model-fallback-config-fixture.js";
import { captureDecisions } from "./decisions.js";

const PRIMARY = "player-one-test-harness/alpha";
const FALLBACK = "player-one-test-harness/beta";

/**
 * The test harness connected through an auth profile: real connection state,
 * so the router keeps the harness rows every chain here names (it keeps only
 * connected providers').
 */
const HARNESS_CONNECTED = {
  profiles: {
    "player-one-test-harness:default": { provider: "player-one-test-harness", mode: "api_key" as const },
  },
};

function arrange() {
  const cfg = makeModelFallbackCfg({
    agents: { defaults: { model: { primary: PRIMARY, fallbacks: [FALLBACK] } } },
    auth: HARNESS_CONNECTED,
  } as never);
  return cfg;
}

async function driveCompiledRoute(cfg: ReturnType<typeof arrange>) {
  // Deliberately NO cache flush here. A real turn does not hand-flush the
  // router; it sees changes because the compile cache invalidates on store
  // revision. Flushing in this helper would hide precisely the staleness bug
  // the group-B scenarios exist to catch -- a change the operator made that
  // the next turn cannot see.
  const route = resolveRoute({ cfg, context: {} });
  if (!route.primary) {
    throw new Error("the scenario routes no model; every case here configures a chain");
  }
  const attempted: string[] = [];
  const outcome = await runWithModelFallback<string>({
    cfg,
    provider: route.primary.provider,
    model: route.primary.model,
    fallbacksOverride: route.fallbacks,
    run: async (provider, model) => {
      attempted.push(`${provider}/${model}`);
      return "served";
    },
  });
  // runWithModelFallback resolves to {result, model, attempts}; the flow
  // truth lives in which model actually served, so surface that too.
  return { route, attempted, served: outcome.result, servedModel: outcome.model };
}

/**
 * The decision records ARE the instrument for the #497 assertions, and they
 * reach transports only if the logger level lets them through. `silent` (the
 * vitest default without an override) suppresses the very thing being
 * captured. Set once and never reset: transports bind to a logger instance,
 * and replacing the cached logger mid-file leaves later captures attached to
 * one nothing writes to. Same lesson as whole-flow.test.ts, relearned here
 * because a new file starts with no override of its own.
 */
beforeAll(() => {
  setLoggerOverride({ level: "warn", consoleLevel: "silent" });
  // Install the capture transport NOW, before any test logs anything.
  // Transports attach to a logger instance, and registering one after earlier
  // tests have already built and cached the logger binds it to something the
  // subsystem loggers are not writing through -- the capture then reads empty
  // in a full-file run while passing in isolation, which is exactly how this
  // surfaced. Opening and immediately closing a window is enough: the
  // transport is process-lifetime, only the collection window is per-test.
  captureDecisions().stop();
});

afterEach(() => {
  resetModelFallbackFixture();
});

/**
 * A harness chain the operator wrote, each model of it allowed. The test harness is never used by itself
 * (canon/fixture-providers.ts), so a harness model only a fallback names would be dropped before the walk; the operator
 * turns each one on, as for any model kept out of automatic use. After the cfg, which seeds a fresh routing store, and
 * the file-level reset clears them with it.
 */
function harnessChainCfg(primary: string, fallbacks: string[]): ReturnType<typeof makeModelFallbackCfg> {
  const cfg = makeModelFallbackCfg({
    agents: { defaults: { model: { primary, fallbacks } } },
    auth: HARNESS_CONNECTED,
  } as never);
  for (const ref of [primary, ...fallbacks]) {
    setModelSwitch("chat", ref, "always");
  }
  return cfg;
}

describe("combination: fallback flow + the reported story (#496 family)", () => {
  it("A1: an operator-ignored primary is dropped CALM -- intent, not fault, end to end", async () => {
    const cfg = arrange();
    // The real write path the routing RPC wraps: the operator ignores alpha.
    setModelIgnored(PRIMARY, true);

    const { route, attempted, served, servedModel } = await driveCompiledRoute(cfg);

    // Compile truth: the fallback leads, and the drop names the operator's
    // own decision -- not an outage.
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(FALLBACK);
    const drop = route.dropped?.find((d) => d.ref === PRIMARY);
    expect(drop?.reason).toBe("operator_ignored");
    // The ignored model LED the chain -- wasPrimary is what lets the card say
    // "serving from <to>" about the right substitution.
    expect(drop?.wasPrimary).toBe(true);

    // Flow truth: the ignored model is never attempted. An ignore is a hard
    // block, not a last resort.
    expect(served).toBe("served");
    expect(servedModel).toBe("beta");
    expect(attempted).toEqual([FALLBACK]);

    // Reported truth: the operator's own decision classifies as intent, and
    // the intent tone renders differently from the fault tone. (#496 was
    // exactly this collapsing: a deliberate ignore presented as an outage.)
    expect(routeDropCause("operator_ignored")).toBe("operator_intent");
    expect(formatRouteDropReason("operator_ignored")).not.toBe(formatRouteDropReason("flagged_unavailable"));
  });

  it("A2: a flagged-unavailable primary is dropped BROKEN, and rejoins only at the back", async () => {
    const cfg = arrange();
    // The automatic flag: a past dispatch said model_not_found.
    markRouteModelUnavailable("player-one-test-harness", "alpha");

    const { route, attempted, served, servedModel } = await driveCompiledRoute(cfg);

    // Compile truth: the healthy fallback leads, and the flagged model is
    // dropped as breakage -- but flagged rows are retryable, so it rejoins at
    // the BACK of the chain rather than vanishing (the documented last-resort
    // behaviour: a stale flag must not become "no working model").
    //
    // The rejoin rule is DOUBLY closed against operator intent:
    // appendLastResortQuarantined accepts a drop only when the reason is
    // flagged_unavailable AND the key is in the retryable set, and since #496
    // an operator ignore does not even reach the first test (its reason is
    // operator_ignored). This arrangement uses markRouteModelUnavailable --
    // dispatch feedback, the retryable path -- so the pin is exact.
    //
    // Diagnostic pattern, agreed with the seam owner: the same rule is pinned
    // at the router seam (router.availability-facts.test.ts). If THIS test
    // fires, read that one first -- both red means the seam moved; theirs
    // green and this red means the composition between resolve and walk
    // broke, which is the class neither layer sees alone.
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(FALLBACK);
    const drop = route.dropped?.find((d) => d.ref === PRIMARY);
    expect(drop?.reason).toBe("flagged_unavailable");
    if (route.fallbacks.length > 0) {
      expect(route.fallbacks[route.fallbacks.length - 1]).toBe(PRIMARY);
    }

    // Flow truth: the healthy model serves; the flagged one is not attempted
    // while a healthy candidate exists.
    expect(served).toBe("served");
    expect(servedModel).toBe("beta");
    expect(attempted[0]).toBe(FALLBACK);

    // Reported truth: breakage is NOT operator intent -- the recovery framing
    // applies, which is the other half of the tone doctrine.
    expect(routeDropCause("flagged_unavailable")).toBeUndefined();
  });
});

describe("combination: route changes propagate to the next turn (group B)", () => {
  it("B1: a reorder through the real write path is served by the NEXT turn", async () => {
    const cfg = arrange();

    // Turn 1: the table says alpha first, and alpha serves.
    const first = await driveCompiledRoute(cfg);
    expect(first.servedModel).toBe("alpha");
    expect(first.attempted).toEqual([PRIMARY]);

    // The operator reorders: beta first. Same write the routing RPC performs.
    writeRoutingTable({ default: { models: [FALLBACK, PRIMARY] } });

    // Turn 2: the change is visible without any restart -- the next compile
    // reflects it and the walk uses it. "How to change routes and then see if
    // the model can see the change", literally.
    const second = await driveCompiledRoute(cfg);
    expect(second.servedModel).toBe("beta");
    expect(second.attempted).toEqual([FALLBACK]);
    // And nothing was dropped: a reorder is not a removal.
    expect(second.route.dropped ?? []).toEqual([]);
  });

  it("B2: ignoring a model mid-session takes effect next turn, reported as intent", async () => {
    const cfg = arrange();

    // Turn 1: alpha leads and serves.
    const first = await driveCompiledRoute(cfg);
    expect(first.servedModel).toBe("alpha");

    // The operator ignores alpha between turns.
    setModelIgnored(PRIMARY, true);

    // Turn 2: never attempted, dropped as the operator's own decision, and
    // the reported story classifies it as intent -- ties group B into group
    // A's vocabulary: a route change is not an outage.
    const second = await driveCompiledRoute(cfg);
    expect(second.servedModel).toBe("beta");
    expect(second.attempted).toEqual([FALLBACK]);
    const drop = second.route.dropped?.find((d) => d.ref === PRIMARY);
    expect(drop?.reason).toBe("operator_ignored");
    expect(routeDropCause("operator_ignored")).toBe("operator_intent");

    // And back: un-ignoring restores the original order on the next turn --
    // the change is a live dial, not a one-way door.
    setModelIgnored(PRIMARY, false);
    const third = await driveCompiledRoute(cfg);
    expect(third.servedModel).toBe("alpha");
  });
});

describe("combination: availability-state mixes with fallback (group C)", () => {
  const EXPLICIT = "player-one-test-harness/sol-like";
  const DEFAULT = "player-one-test-harness/opus-like";
  const EXPLICIT_WINDOW = 372_000; // the live codex-surface figure from the sol->opus case

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.delete(EXPLICIT);
    MODEL_CONTEXT_TOKEN_CACHE.delete(DEFAULT);
  });

  function arrangeFit() {
    MODEL_CONTEXT_TOKEN_CACHE.set(EXPLICIT, EXPLICIT_WINDOW);
    MODEL_CONTEXT_TOKEN_CACHE.set(DEFAULT, 1_000_000);
    return harnessChainCfg(EXPLICIT, [DEFAULT]);
  }

  async function driveWithProjected(
    cfg: ReturnType<typeof arrangeFit>,
    projected: number,
    measurement?: { tokens: number; measuredOn?: { provider: string; model: string } },
  ) {
    const attempted: string[] = [];
    const outcome = await runWithModelFallback<string>({
      cfg,
      provider: "player-one-test-harness",
      model: "sol-like",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      ...(measurement ? { getProjectedInputMeasurement: () => measurement } : {}),
      run: async (provider, model) => {
        attempted.push(`${provider}/${model}`);
        return "served";
      },
    });
    return { attempted, servedModel: outcome.model };
  }

  /**
   * C1, evolved for #503 into the two-sided measurement rule.
   *
   * The live sol->opus case was ruled NO DEFECT, and #503 then made the reason
   * explicit: the tight 1.05 cushion is only honest when the projection is real
   * evidence about THIS model's tokenizer. So the rule has two sides, and the
   * suite pins both -- plus the deviation, because "beyond the band" is where
   * the two sides stop disagreeing.
   *
   * Note from the fact owner, worth keeping beside the band case: the
   * controller DROPS measuredOn whenever pending text or a turn-carry makes the
   * number composite. A scenario that queues input between observation and
   * admission therefore lands in the band path BY DESIGN, not by defect.
   */
  it("C1a same-family evidence: the tight cushion stands and the primary is deferred", async () => {
    const cfg = arrangeFit();
    const projected = 360_000; // 360k * 1.05 = 378k > 372k

    const { attempted, servedModel } = await driveWithProjected(cfg, projected, {
      tokens: projected,
      // Counted inside the primary's own family: real evidence about this
      // tokenizer, so the tight margin is entitled to act on it.
      measuredOn: { provider: "player-one-test-harness", model: "sol-like-sibling" },
    });

    expect(attempted).toEqual([DEFAULT]);
    expect(servedModel).toBe("opus-like");
  });

  it("C1b absent provenance at the same size: no deferral -- the provider is the truth-teller", async () => {
    const cfg = arrangeFit();
    const projected = 360_000;

    // Same number, no provenance. Without knowing which tokenizer produced it,
    // the estimate band applies instead of the tight cushion: the run dispatches
    // and lets the provider's own overflow error be the truth, rather than
    // demoting a model on a number that may not transfer.
    const { attempted, servedModel } = await driveWithProjected(cfg, projected, { tokens: projected });

    expect(attempted).toEqual([EXPLICIT]);
    expect(servedModel).toBe("sol-like");
  });

  it("C1c beyond the band: cross-family or not, an impossible thread still defers", async () => {
    // The accepted deviation, pinned as its own case: a thread far beyond the
    // window is not a tokenizer disagreement, so provenance stops mattering.
    MODEL_CONTEXT_TOKEN_CACHE.set(EXPLICIT, 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(DEFAULT, 1_000_000);
    const cfg = harnessChainCfg(EXPLICIT, [DEFAULT]);

    const { attempted, servedModel } = await driveWithProjected(cfg, 180_000, { tokens: 180_000 });

    expect(attempted).toEqual([DEFAULT]);
    expect(servedModel).toBe("opus-like");
  });

  it("C1 boundary: comfortably inside the window, the explicit model is admitted and serves", async () => {
    const cfg = arrangeFit();
    // Computed from the real constant so the pin moves with the margin rather
    // than drifting from it.
    const projected = Math.floor(EXPLICIT_WINDOW / MODEL_FIT_DOWNSIZE_MARGIN) - 1_000;

    const { attempted, servedModel } = await driveWithProjected(cfg, projected);

    expect(attempted).toEqual([EXPLICIT]);
    expect(servedModel).toBe("sol-like");
  });
});

describe("combination B3: the compiled route and the choosing surface AGREE (ruling 23)", () => {
  it("an operator ignore: annotated as intent, and absent from the chain entirely", async () => {
    const cfg = arrange();
    setModelIgnored(PRIMARY, true);

    const route = resolveRoute({ cfg, context: {} });
    const annotation = collectModelAvailabilityAnnotations()("player-one-test-harness", "alpha");

    // The annotation side: the choosing surface tells the operator this is
    // THEIR decision, not an outage.
    expect(annotation, "models.list annotation missing for the ignored model").toBeTruthy();
    expect(annotation?.reason, "annotation side diverged from the compile").toBe("model_ignored");
    expect(annotation?.source).toBe("operator");

    // The compile side: intent is a hard block -- not primary, not fallback,
    // not last resort.
    const chain = [`${route.primary?.provider}/${route.primary?.model}`, ...route.fallbacks];
    expect(chain, "compile side diverged from the annotation: ignored model still in chain").not.toContain(PRIMARY);
  });

  it("an automatic flag: annotated as automatic, and allowed at the BACK only", async () => {
    const cfg = arrange();
    markRouteModelUnavailable("player-one-test-harness", "alpha");

    const route = resolveRoute({ cfg, context: {} });
    const annotation = collectModelAvailabilityAnnotations()("player-one-test-harness", "alpha");

    expect(annotation?.reason, "annotation side diverged from the compile").toBe("model_unavailable");
    expect(annotation?.source).toBe("automatic");

    // The agreement for automatic flags is subtler than absence: the model is
    // NOT preferred (never the primary) but MAY stand at the back as the
    // documented last resort. Both surfaces telling that same story is the
    // invariant; an annotation saying unavailable while the compile leads
    // with the model -- or the compile hiding it while the annotation says
    // nothing -- is the D-family divergence this test exists to name.
    expect(`${route.primary?.provider}/${route.primary?.model}`, "compile side leads with a flagged model").toBe(
      FALLBACK,
    );
    if (route.fallbacks.includes(PRIMARY)) {
      expect(route.fallbacks[route.fallbacks.length - 1]).toBe(PRIMARY);
    }
  });
});

/**
 * #497: a success record says WHY the requested model did not serve.
 *
 * `reason` on `candidate_succeeded` carries the REQUESTED model's displacement
 * reason, not the winner's own state -- sourced from its failed attempt, or
 * from a context-fit deferral, which produces no attempt at all. It is absent
 * when the requested model itself served, because a late success is not a
 * displacement.
 *
 * Asserted as relationships against the imported vocabulary, per the standing
 * split with the fix's author: their unit suite pins the derivation, this pins
 * that the whole flow carries it.
 */
describe("combination: the success record explains the displacement (#497)", () => {
  const REQUESTED = "player-one-test-harness/req";
  const OTHER = "player-one-test-harness/other";

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.delete(REQUESTED);
    MODEL_CONTEXT_TOKEN_CACHE.delete(OTHER);
  });

  async function driveCapturing(params: {
    cfg: ReturnType<typeof makeModelFallbackCfg>;
    projected: number;
    measurement?: { tokens: number; measuredOn?: { provider: string; model: string } };
    run: (provider: string, model: string) => Promise<string>;
    beforeUndersizedCandidate?: () => Promise<{ compacted: boolean; projectedInputTokens: number }>;
    getProjected?: () => number;
  }) {
    const capture = captureDecisions();
    try {
      const outcome = await runWithModelFallback<string>({
        cfg: params.cfg,
        provider: "player-one-test-harness",
        model: "req",
        sessionInputTokens: params.projected,
        getProjectedInputTokens: params.getProjected ?? (() => params.projected),
        ...(params.measurement ? { getProjectedInputMeasurement: () => params.measurement } : {}),
        ...(params.beforeUndersizedCandidate
          ? { beforeUndersizedCandidate: params.beforeUndersizedCandidate as never }
          : {}),
        run: params.run,
      });
      return { outcome, decisions: capture.decisions };
    } finally {
      capture.stop();
    }
  }

  it("a fit-deferred primary: the success says context_too_small, not unknown", async () => {
    // {9a2}'s live sol->opus case. The requested model was never attempted at
    // all -- it was deferred on fit -- so before #497 the success record had
    // no attempt to source a reason from and reported `unknown`.
    MODEL_CONTEXT_TOKEN_CACHE.set(REQUESTED, 372_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(OTHER, 1_000_000);
    const cfg = harnessChainCfg(REQUESTED, [OTHER]);

    const { outcome, decisions } = await driveCapturing({
      cfg,
      projected: 360_000,
      measurement: {
        tokens: 360_000,
        measuredOn: { provider: "player-one-test-harness", model: "req-sibling" },
      },
      run: async () => "served",
    });

    expect(outcome.model).toBe("other");
    const success = decisions.find((d) => d.decision === "candidate_succeeded");
    expect(success, "a success record must exist").toBeTruthy();
    expect(success?.reason).toBe("context_too_small");
  });

  it("the negative: a requested model that serves LATE reports no displacement", async () => {
    // The sharpest trap, per the fix's author: BOTH inputs that could falsely
    // claim displacement are present -- the primary was fit-deferred, and a
    // fallback failed -- yet the requested model itself ends up serving, so
    // there is no displacement to report. A derivation that reached for
    // "any attempt" or "the deferral flag" would answer here and be wrong.
    // The trap needs the fallback to genuinely FAIL, not to be deferred too:
    // an undersized fallback is skipped, leaving `attempts` empty, and a clean
    // first-candidate win emits no success record at all. So the fallback gets
    // a window it fits, and the requested primary is the only deferred one.
    MODEL_CONTEXT_TOKEN_CACHE.set(REQUESTED, 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(OTHER, 1_000_000);
    const cfg = harnessChainCfg(REQUESTED, [OTHER]);

    let projected = 180_000;
    const { outcome, decisions } = await driveCapturing({
      cfg,
      projected,
      getProjected: () => projected,
      // A fit-deferred primary can only serve late through compaction: the
      // estimate band guarantees it also fails the physical-fit check, so
      // without this it is skipped rather than retried.
      beforeUndersizedCandidate: async () => {
        projected = 4_000;
        return { compacted: true, projectedInputTokens: projected };
      },
      run: async (_provider, model) => {
        if (model === "other") {
          throw new Error("529 overloaded");
        }
        return "served";
      },
    });

    expect(outcome.model).toBe("req");
    const success = decisions.find((d) => d.decision === "candidate_succeeded");
    expect(success, "a success record must exist").toBeTruthy();
    // The requested model served. Late is not displaced.
    expect(success?.reason ?? null).toBeNull();
  });
});
