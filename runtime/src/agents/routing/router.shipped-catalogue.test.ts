import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { curatedModelsForRole, toModelEntry } from "../../catalog/curated-models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { setRoutingDbPathForTests } from "./store.js";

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
    // A prepared agent task on the passthrough agent that declares no scope runs with routingScope "passthrough"
    // (Flowdown's semantic lint is one), and the need table names no such scope, so with no operator rule the
    // capability tier answers it ahead of the default chain.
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
