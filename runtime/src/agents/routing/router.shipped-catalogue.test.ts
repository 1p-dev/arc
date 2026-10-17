import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { curatedModelsForRole, toModelEntry } from "../../catalog/curated-models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { FLOWDOWN_LINT_ROUTING_SCOPE, SUMMARISE_FILE_ROUTING_SCOPE } from "./needs.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const { _routerInternals, flushRouterCaches, primeRouterCatalog, resolveProviderFlagships, resolveRoute } =
  await import("./router.js");

/**
 * What the router does with the catalogue this build ships, primed from its real rows. The tests beside this one
 * route over inline rows, so a grade or `recommended` edit in a provider file could move the main agent's default,
 * a provider's flagship or a capability route with all of them still green. These pin those answers on the real
 * rows, found by what they are and never by id.
 */

/** The providers that serve Claude through their own catalogue file, each with one recommended row. */
const CLAUDE_PROVIDERS = ["anthropic", "anthropic-vertex", "amazon-bedrock"] as const;

/** Anthropic's cheapest row by input price: its small, fast tier, found by price rather than by any grade. */
function cheapestAnthropicRow() {
  const rows = realCatalogue.all().filter((handle) => handle.provider === "anthropic" && handle.row.cost);
  const [cheapest] = rows.toSorted((a, b) => (a.row.cost?.input ?? 0) - (b.row.cost?.input ?? 0));
  if (!cheapest) {
    throw new Error("the real catalogue has no priced anthropic row");
  }
  return cheapest;
}

function routeChain(route: ReturnType<typeof resolveRoute>): string[] {
  return route.primary ? [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks] : [];
}

beforeEach(async () => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-shipped-catalogue-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(realCatalogue.all().map((handle) => toModelEntry(handle.row)));
  await primeRouterCatalog();
});

afterEach(() => {
  _routerInternals.primedCatalogForTests = null;
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
});

describe("the shipped catalogue's flagships", () => {
  it("makes each Claude provider's recommended row its flagship", () => {
    const flagships = resolveProviderFlagships({});
    for (const provider of CLAUDE_PROVIDERS) {
      expect(flagships[provider], provider).toBe(realCatalogue.recommended(provider).id);
    }
  });

  it("leads the main agent's implicit default with Anthropic's recommended row", () => {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
    expect(route.source).toBe("platform");
    expect(routeChain(route)[0]).toBe(realCatalogue.recommended("anthropic").ref);
  });
});

describe("the shipped catalogue's capability routes for Anthropic's small tier", () => {
  it("admits the cheapest Anthropic row to the chat, passthrough and agentic routes only", () => {
    const cheap = cheapestAnthropicRow();
    expect(cheap.row.recommended).not.toBe(true);
    // Graded agentic, so the routes that keep only agentic rows admit it where it is graded native.
    expect(curatedModelsForRole("agentic")).toContain(cheap.ref);
    expect(curatedModelsForRole("chat")).toContain(cheap.ref);
    expect(curatedModelsForRole("passthrough")).toContain(cheap.ref);
    // No tool-use, coding or reasoning grade at native: it is not a tool-calling standout, a coder or a reasoner.
    expect(curatedModelsForRole("tool-use")).not.toContain(cheap.ref);
    expect(curatedModelsForRole("coding")).not.toContain(cheap.ref);
    expect(curatedModelsForRole("reasoning")).not.toContain(cheap.ref);
  });

  it("answers a passthrough-scoped run on the passthrough agent from the passthrough route, not the default", () => {
    // A prepared agent task on the passthrough agent that declares no scope runs with routingScope "passthrough",
    // which its route role gives it, and the need table names no such scope, so with no operator rule the capability
    // tier answers it ahead of the default chain. Flowdown's semantic lint declares its own scope, so it is not one.
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    const route = resolveRoute({ cfg: {}, context: { agentId: "passthrough", scope: "passthrough" } });
    expect(route.source).toBe("capability");
    expect(route.role).toBe("passthrough");
    const expected = curatedModelsForRole("passthrough").filter((ref) => ref.startsWith("anthropic/"));
    expect(expected.length).toBeGreaterThan(0);
    expect(routeChain(route)).toEqual(expected);
    expect(routeChain(route)[0]).toBe(cheapestAnthropicRow().ref);
    expect(routeChain(route)).not.toContain(realCatalogue.recommended("anthropic").ref);
  });
});

describe("Flowdown's semantic lint on the shipped catalogue", () => {
  /** The context both lint passes route under: the passthrough agent and the scope the lint declares. */
  const LINT = { agentId: "passthrough", scope: FLOWDOWN_LINT_ROUTING_SCOPE } as const;
  /** What a run on the passthrough agent gets from its route role when it declares no scope. */
  const PASSTHROUGH_SCOPED = { agentId: "passthrough", scope: "passthrough" } as const;

  function connectAnthropic(): void {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  }

  /** Writes the routing table. The compiled routes key on the store's revision, so the next resolve reads it. */
  function rules(table: Parameters<typeof writeRoutingTable>[0]): void {
    writeRoutingTable(table);
  }

  it("runs on the implicit default chain with Anthropic connected and no rules, not on the passthrough route", () => {
    connectAnthropic();
    const lint = resolveRoute({ cfg: {}, context: LINT });
    // Before Haiku 5.5 was graded agentic the passthrough route was empty, so the lint fell through to this chain:
    // the implicit default, which the catalogue change left on each provider's recommended row.
    const implicit = resolveRoute({ cfg: {}, context: { agentId: "main" } });
    expect(lint.source).toBe("platform");
    expect(routeChain(lint)).toEqual(routeChain(implicit));
    expect(routeChain(lint)[0]).toBe(realCatalogue.recommended("anthropic").ref);
    // The passthrough route is not empty on this catalogue, so the lint's chain is the scope's doing.
    const passthrough = resolveRoute({ cfg: {}, context: PASSTHROUGH_SCOPED });
    expect(passthrough.source).toBe("capability");
    expect(routeChain(lint)).not.toEqual(routeChain(passthrough));
    expect(routeChain(lint)).not.toContain(cheapestAnthropicRow().ref);
  });

  it("runs on the operator's configured default chain when there is one", () => {
    connectAnthropic();
    const cheap = cheapestAnthropicRow();
    const recommended = realCatalogue.recommended("anthropic");
    rules({ default: { models: [recommended.ref, cheap.ref] } });
    const lint = resolveRoute({ cfg: {}, context: LINT });
    expect(lint.source).toBe("default");
    expect(routeChain(lint)).toEqual([recommended.ref, cheap.ref]);
  });

  it("is routed by an operator rule on its scope, and by a rule on the passthrough agent", () => {
    connectAnthropic();
    const cheap = cheapestAnthropicRow();
    rules({
      rules: [
        { id: "lint", when: [{ provider: "scope", value: FLOWDOWN_LINT_ROUTING_SCOPE }], use: { models: [cheap.ref] } },
      ],
    });
    const byScope = resolveRoute({ cfg: {}, context: LINT });
    expect(byScope.source).toBe("rule");
    expect(byScope.matchedRuleId).toBe("lint");
    expect(routeChain(byScope)).toEqual([cheap.ref]);
    // The rule names the lint alone: another run on the passthrough agent keeps its own route.
    expect(resolveRoute({ cfg: {}, context: PASSTHROUGH_SCOPED }).source).toBe("capability");

    rules({
      rules: [
        { id: "passthrough-agent", when: [{ provider: "agent", value: "passthrough" }], use: { models: [cheap.ref] } },
      ],
    });
    const byAgent = resolveRoute({ cfg: {}, context: LINT });
    expect(byAgent.source).toBe("rule");
    expect(byAgent.matchedRuleId).toBe("passthrough-agent");
    expect(routeChain(byAgent)).toEqual([cheap.ref]);
  });

  it("is no longer matched by a rule on the passthrough scope, which only the role-derived scope carries", () => {
    // Before it declared a scope, the lint carried "passthrough" from its route role, so a rule on that scope matched
    // it. No surface ever offered that value (the routing page's scope list, the scope condition's description, the
    // config-routing skill), and a run carries one scope, so the lint's own scope replaces it.
    connectAnthropic();
    rules({
      rules: [
        {
          id: "passthrough-scope",
          when: [{ provider: "scope", value: "passthrough" }],
          use: { models: [cheapestAnthropicRow().ref] },
        },
      ],
    });
    expect(resolveRoute({ cfg: {}, context: PASSTHROUGH_SCOPED }).matchedRuleId).toBe("passthrough-scope");
    const lint = resolveRoute({ cfg: {}, context: LINT });
    expect(lint.source).toBe("platform");
    expect(lint.matchedRuleId).toBeUndefined();
  });

  it("leaves the passthrough agent's other jobs where they were", () => {
    connectAnthropic();
    const cheap = routeChain(resolveRoute({ cfg: {}, context: { need: "cheap" } }));
    expect(cheap.length).toBeGreaterThan(0);
    // summarise_file declares its own scope and Fold arrives on its own surface: both run by the cheap need.
    for (const context of [
      { agentId: "passthrough", scope: SUMMARISE_FILE_ROUTING_SCOPE },
      { agentId: "passthrough", surface: "fold" },
    ]) {
      const route = resolveRoute({ cfg: {}, context });
      expect(route.source, JSON.stringify(context)).toBe("need");
      expect(routeChain(route), JSON.stringify(context)).toEqual(cheap);
    }
    // A provider probe's scope names no need and no role: the default chain, as the lint's does.
    const probe = resolveRoute({ cfg: {}, context: { agentId: "passthrough", scope: "test" } });
    expect(probe.source).toBe("platform");
    expect(routeChain(probe)).toEqual(routeChain(resolveRoute({ cfg: {}, context: LINT })));
  });
});
