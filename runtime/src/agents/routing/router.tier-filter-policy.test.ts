import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * old tracker #345 was not a wrong filter, it was a MISSING one. Only the
 * implicit default chain validated credentials; every other tier compiled
 * through `compileChain`, which looks at parseability, catalogue membership
 * and the unavailable flag and never at whether the operator has connected the
 * provider. A worker scoped to `coding` was handed a provider it had no
 * credentials for and died at startup instead of falling through.
 *
 * The fix deliberately filters at RESOLUTION rather than inside `compileChain`
 * -- the compiled cache keys on the store revision and the catalogue signature,
 * and connecting a provider bumps neither, so a compile-time filter would
 * ignore a provider you just connected. That decision is what makes this
 * guard necessary: the filter is applied once per tier, by hand, at each
 * `return toResolved(...)` site. Nothing structural ties them together, so a
 * SEVENTH tier added later reproduces #345 exactly.
 *
 * router.test.ts covers the behaviour of all six tiers that exist today. This
 * covers the one thing a behavioural test cannot: a tier nobody has written
 * yet. It is a review tripwire rather than a proof -- it reads the source and
 * asks whether each tier's block mentions the filter, which a sufficiently
 * indirect call would defeat. That is fine. It fails on the shape #345
 * actually took, which was a new branch that simply never called it.
 */

const routerSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "router.ts"), "utf8");

type TierPolicy = {
  /** How this tier becomes credential-aware, or why it deliberately is not. */
  filtering: "restrict-call" | "connection-aware-chain" | "unfiltered-by-design";
  why: string;
};

/**
 * Every value of `ResolvedRoute["source"]`. Adding one without a decision here
 * fails, which is the whole point: the decision is the deliverable, not the
 * entry.
 */
const TIER_POLICY: Record<string, TierPolicy> = {
  activation: {
    filtering: "unfiltered-by-design",
    why: "A deliberate operator activation must fail with a clear auth error rather than silently reroute.",
  },
  session: {
    filtering: "unfiltered-by-design",
    why: "Same as activation: a per-chat pin is an explicit choice, so it fails loudly instead of being filtered away.",
  },
  rule: {
    filtering: "restrict-call",
    why: "Operator-written chains are filtered and the shrink is reported, unless the rule is catalogue-derived via a { role } ref.",
  },
  pool_strategy: {
    filtering: "restrict-call",
    why: "Active pool strategy chains (named profile or auto list) are filtered with restrictToConnectedProviders and dropped entries are reported.",
  },
  need: {
    filtering: "connection-aware-chain",
    why: "pickFor ranks only the job's account and keeps to what resolveNeedChain's usable check passes (connected()), and resolveNeedChain also restricts the compiled chain, so an operator pick on an unconnected provider falls through.",
  },
  capability: {
    filtering: "restrict-call",
    why: "#345 itself: the curated catalogue grades models but does not know who is connected, so this tier offered providers the tenant never connected.",
  },
  default: {
    filtering: "restrict-call",
    why: "Operator-written, so filtered and reported like a rule chain.",
  },
  platform: {
    filtering: "connection-aware-chain",
    why: "implicitDefaultChain is built FROM the connected ids, so it cannot offer an unconnected provider and needs no separate filter.",
  },
  none: {
    filtering: "unfiltered-by-design",
    why: "No tier resolved and no connected provider has a model: the route names no model, so there is no chain to filter.",
  },
};

function declaredSources(): string[] {
  // A route that names a model declares its tiers as a union; the route with
  // no model (NoRoute) declares its one source on its own.
  const match = /source:\s*((?:"[a-z_]+"|\s*\|\s*)+);/.exec(routerSource);
  const none = /export type NoRoute = \{[^}]*source:\s*"([a-z_]+)";/.exec(routerSource);
  if (!match || !none) {
    throw new Error("could not read the ResolvedRoute source union; the guard cannot pass vacuously");
  }
  return [...[...match[1].matchAll(/"([a-z_]+)"/g)].map((entry) => entry[1]), none[1]].toSorted();
}

/** Every `source: "x"` the resolver actually emits, in file order. */
function emittedSources(): Array<{ source: string; index: number }> {
  return [...routerSource.matchAll(/source:\s*"([a-z_]+)",/g)].map((match) => ({
    source: match[1],
    index: match.index,
  }));
}

describe("route tier credential-filter policy (#345)", () => {
  const declared = declaredSources();
  const emitted = emittedSources();

  it("reads the router source, so nothing below passes vacuously", () => {
    expect(declared.length).toBeGreaterThan(0);
    expect(emitted.length).toBeGreaterThan(0);
  });

  it("declares exactly the tiers it emits", () => {
    expect([...new Set(emitted.map((entry) => entry.source))].toSorted()).toEqual(declared);
  });

  it("has a filtering decision recorded for every tier", () => {
    // A new tier lands here first. Write down which of the three it is and why,
    // and the behavioural case belongs in router.test.ts alongside the rest.
    expect(Object.keys(TIER_POLICY).toSorted()).toEqual(declared);
  });

  it("gives every tier a reason, not just a label", () => {
    for (const [source, policy] of Object.entries(TIER_POLICY)) {
      expect({ source, hasWhy: policy.why.trim().length > 20 }).toEqual({ source, hasWhy: true });
    }
  });

  for (const [position, entry] of emitted.entries()) {
    const policy = TIER_POLICY[entry.source];
    if (!policy || policy.filtering === "unfiltered-by-design") {
      continue;
    }
    it(`resolves the ${entry.source} tier through a credential-aware chain`, () => {
      // The tier's own block: from the previous tier's return to this one.
      const from = position === 0 ? 0 : emitted[position - 1].index;
      const block = routerSource.slice(from, entry.index);
      // The quarantine fail-open's route (restored models only) is filtered by
      // the connected ids it reads through connectedProviderIds.
      const needle =
        policy.filtering === "restrict-call" ? /restrictToConnectedProviders/ : /connected\(\)|connectedProviderIds\(/;
      const mentions = needle.test(block);
      expect({ tier: entry.source, mentions }).toEqual({
        tier: entry.source,
        mentions: true,
      });
    });
  }
});
