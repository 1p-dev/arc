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

import { afterEach, describe, expect, it } from "vitest";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../context-cache.js";
import { MODEL_FIT_DOWNSIZE_MARGIN } from "../../sessions/model-fit-check.js";
import { formatRouteDropReason, routeDropCause } from "../routing/drop-reason.js";
import { collectModelAvailabilityAnnotations } from "../availability-annotation.js";
import { markRouteModelUnavailable, resolveRoute } from "../routing/router.js";
import { setModelIgnored, writeRoutingTable } from "../routing/store.js";
import { runWithModelFallback } from "../model-fallback.js";
import {
  makeModelFallbackCfg,
  resetModelFallbackFixture,
} from "../test-helpers/model-fallback-config-fixture.js";

const PRIMARY = "easy-test-harness/alpha";
const FALLBACK = "easy-test-harness/beta";

function arrange() {
  const cfg = makeModelFallbackCfg({
    agents: { defaults: { model: { primary: PRIMARY, fallbacks: [FALLBACK] } } },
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

afterEach(() => {
  resetModelFallbackFixture();
});

describe("combination: fallback flow + the reported story (#496 family)", () => {
  it("A1: an operator-ignored primary is dropped CALM -- intent, not fault, end to end", async () => {
    const cfg = arrange();
    // The real write path the routing RPC wraps: the operator ignores alpha.
    setModelIgnored(PRIMARY, true);

    const { route, attempted, served, servedModel } = await driveCompiledRoute(cfg);

    // Compile truth: the fallback leads, and the drop names the operator's
    // own decision -- not an outage.
    expect(`${route.primary.provider}/${route.primary.model}`).toBe(FALLBACK);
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
    expect(formatRouteDropReason("operator_ignored")).not.toBe(
      formatRouteDropReason("flagged_unavailable"),
    );
  });

  it("A2: a flagged-unavailable primary is dropped BROKEN, and rejoins only at the back", async () => {
    const cfg = arrange();
    // The automatic flag: a past dispatch said model_not_found.
    markRouteModelUnavailable("easy-test-harness", "alpha");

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
    expect(`${route.primary.provider}/${route.primary.model}`).toBe(FALLBACK);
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
  const EXPLICIT = "easy-test-harness/sol-like";
  const DEFAULT = "easy-test-harness/opus-like";
  const EXPLICIT_WINDOW = 372_000; // the live codex-surface figure from the sol->opus case

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.delete(EXPLICIT);
    MODEL_CONTEXT_TOKEN_CACHE.delete(DEFAULT);
  });

  function arrangeFit() {
    MODEL_CONTEXT_TOKEN_CACHE.set(EXPLICIT, EXPLICIT_WINDOW);
    MODEL_CONTEXT_TOKEN_CACHE.set(DEFAULT, 1_000_000);
    return makeModelFallbackCfg({
      agents: { defaults: { model: { primary: EXPLICIT, fallbacks: [DEFAULT] } } },
    } as never);
  }

  async function driveWithProjected(cfg: ReturnType<typeof arrangeFit>, projected: number) {
    const attempted: string[] = [];
    const outcome = await runWithModelFallback<string>({
      cfg,
      provider: "easy-test-harness",
      model: "sol-like",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      run: async (provider, model) => {
        attempted.push(`${provider}/${model}`);
        return "served";
      },
    });
    return { attempted, servedModel: outcome.model };
  }

  it("C1: a thread that does not fit the explicit model under the margin defers it -- the fitting candidate serves", async () => {
    // The live 2026-08-20 shape, ruled NO DEFECT: explicit sol, projected
    // ~354k+, sol's codex-surface window 372k, margin 1.05 -> deferred, the
    // session default served, and the card told the truth. This pins the
    // correct behaviour at the same numbers.
    const cfg = arrangeFit();
    const projected = 360_000; // 360k * 1.05 = 378k > 372k: does not fit with margin

    const { attempted, servedModel } = await driveWithProjected(cfg, projected);

    // The explicit model is DEFERRED, not attempted and not an error: the
    // admission gate orders the route so a comfortably fitting candidate runs
    // first. The user gets an answer, from the model that fits.
    expect(attempted).toEqual([DEFAULT]);
    expect(servedModel).toBe("opus-like");
  });

  it("C1 boundary: inside the margin, the explicit model is admitted and serves", async () => {
    const cfg = arrangeFit();
    // Chosen against the real constant so the pin moves with the margin
    // rather than silently drifting from it: just inside the line.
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
    const annotation = collectModelAvailabilityAnnotations()("easy-test-harness", "alpha");

    // The annotation side: the choosing surface tells the operator this is
    // THEIR decision, not an outage.
    expect(annotation, "models.list annotation missing for the ignored model").toBeTruthy();
    expect(annotation?.reason, "annotation side diverged from the compile").toBe("model_ignored");
    expect(annotation?.source).toBe("operator");

    // The compile side: intent is a hard block -- not primary, not fallback,
    // not last resort.
    const chain = [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks];
    expect(chain, "compile side diverged from the annotation: ignored model still in chain").not.toContain(
      PRIMARY,
    );
  });

  it("an automatic flag: annotated as automatic, and allowed at the BACK only", async () => {
    const cfg = arrange();
    markRouteModelUnavailable("easy-test-harness", "alpha");

    const route = resolveRoute({ cfg, context: {} });
    const annotation = collectModelAvailabilityAnnotations()("easy-test-harness", "alpha");

    expect(annotation?.reason, "annotation side diverged from the compile").toBe("model_unavailable");
    expect(annotation?.source).toBe("automatic");

    // The agreement for automatic flags is subtler than absence: the model is
    // NOT preferred (never the primary) but MAY stand at the back as the
    // documented last resort. Both surfaces telling that same story is the
    // invariant; an annotation saying unavailable while the compile leads
    // with the model -- or the compile hiding it while the annotation says
    // nothing -- is the D-family divergence this test exists to name.
    expect(`${route.primary.provider}/${route.primary.model}`, "compile side leads with a flagged model").toBe(
      FALLBACK,
    );
    if (route.fallbacks.includes(PRIMARY)) {
      expect(route.fallbacks[route.fallbacks.length - 1]).toBe(PRIMARY);
    }
  });
});
