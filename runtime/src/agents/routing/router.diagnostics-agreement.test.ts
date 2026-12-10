import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";

/**
 * "Does this rule apply?" has TWO implementations (divergence D6 in the
 * routing/fallover map).
 *
 * The predicate ENGINE is shared and sound -- both sides evaluate through
 * `compilePredicate` / `matchesPredicate` in `routing/providers.ts`. What is
 * NOT shared is the admission logic around it. The router additionally drops a
 * rule whose compiled chain has no surviving models, applies the connected-
 * provider filter, and skips voice-specific rules without live voice priority.
 * `diagnostics.ts` models none of those: `hasConfiguredRoute` asks only whether
 * the TABLE names any models.
 *
 * That gap is invisible until a chain collapses, and then the operator is told
 * a live rule is dead. `shadowed_rule` and `flowdown_stages_collapsed` are the
 * two verdicts built on this, and both are advisory -- they never steer a live
 * turn -- which is why the remedy class is DOCUMENT rather than a fix. These
 * tests pin the agreement where it holds and DEMONSTRATE the divergence where
 * it does not, so the boundary is a recorded fact rather than a surprise.
 */

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { flushRouterCaches, primeRouterCatalog, resolveRoute } = await import("./router.js");
const { closeRoutingStore, setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } = await import("./store.js");
const { setProvidersDbPathForTests, upsertProvider } = await import("../providers/store.js");
const { diagnoseRoutingTable } = await import("./diagnostics.js");

const FIRST_CHOICE = "anthropic/claude-test-opus";
const SECOND_CHOICE = "openai/gpt-test-4";

// Both providers connected by an account (a key on the row is retired and never counts).
const CFG = {
  models: {
    providers: {
      anthropic: { models: [{ id: "claude-test-opus" }] },
      openai: { models: [{ id: "gpt-test-4" }] },
    },
  },
  auth: {
    profiles: {
      "anthropic:default": { provider: "anthropic", mode: "api_key" },
      "openai:default": { provider: "openai", mode: "api_key" },
    },
  },
} as unknown as PlayerOneConfig;

/**
 * Two rules matching the SAME context, in order. `predicatesSubsume` proves the
 * later one unreachable on the table alone, which is exactly the input the
 * shadowing analysis is built for.
 */
const TABLE: ModelRoutingConfig = {
  rules: [
    {
      id: "preferred",
      when: [{ provider: "agent", value: "shadow-probe" }],
      use: { models: [FIRST_CHOICE] },
    },
    {
      id: "runner-up",
      when: [{ provider: "agent", value: "shadow-probe" }],
      use: { models: [SECOND_CHOICE] },
    },
  ],
  default: { models: [SECOND_CHOICE] },
};

function catalogueRows() {
  return [
    { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"] },
    { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"] },
  ];
}

function shadowWarningFor(table: ModelRoutingConfig, ruleId: string) {
  return diagnoseRoutingTable(table).find(
    (diagnostic) => diagnostic.code === "shadowed_rule" && diagnostic.ruleId === ruleId,
  );
}

describe("the rule-shadowing verdict against the router's actual choice", () => {
  let root: string;

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "router-diagnostics-agreement-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(catalogueRows());
    await primeRouterCatalog(CFG);
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
  });

  it("agrees with the router when nothing collapses", async () => {
    writeRoutingTable(TABLE);
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: { agentId: "shadow-probe" } });

    // Both halves say the same thing: the earlier rule answers, the later one
    // is unreachable. This is the case the shadowing analysis exists for, and
    // it is correct here.
    expect(shadowWarningFor(TABLE, "runner-up")).toBeDefined();
    expect(route.source).toBe("rule");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(FIRST_CHOICE);
  });

  it("DIVERGES once the earlier rule's chain collapses: the 'unreachable' rule is what answers", async () => {
    writeRoutingTable(TABLE);
    // Collapse the preferred rule's chain without touching the table: the
    // operator ignored its only model. Nothing about the TABLE changed, which
    // is precisely why the validator cannot see it.
    setModelIgnored(FIRST_CHOICE, true);
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: { agentId: "shadow-probe" } });

    // The validator still calls runner-up unreachable...
    expect(shadowWarningFor(TABLE, "runner-up")).toBeDefined();
    // ...and the router routes straight through it.
    expect(route.source).toBe("rule");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(SECOND_CHOICE);
    // The collapse is reported on the route, so the router's own answer is
    // honest -- the drop is carried down from the bypassed rule.
    expect((route.dropped ?? []).map((entry) => entry.ref)).toContain(FIRST_CHOICE);
  });

  it("gives the operator no compensating signal that the shadowing verdict went stale", async () => {
    writeRoutingTable(TABLE);
    setModelIgnored(FIRST_CHOICE, true);
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const diagnostics = diagnoseRoutingTable(TABLE);

    // This is the operator-facing bite, and the reason the divergence is worth
    // recording rather than shrugging at. The table is diagnosed as if every
    // model in it were usable, so there is no warning that `preferred` cannot
    // serve, and the only rule-level statement the operator gets is the one
    // that is now wrong. A validator that knew about the collapse would either
    // withdraw the shadowing verdict or say the earlier rule is empty; it says
    // neither.
    expect(diagnostics.some((d) => d.ruleId === "preferred")).toBe(false);
    expect(shadowWarningFor(TABLE, "runner-up")).toBeDefined();
  });
});
