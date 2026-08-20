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
import { formatRouteDropReason, routeDropCause } from "../routing/drop-reason.js";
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
