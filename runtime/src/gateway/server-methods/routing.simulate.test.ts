import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `routing.test` is the SIMULATOR: the surface behind the UI Routing tab and
 * the plugin `routing` tool's `simulate` action, answering "which models would
 * this context actually get".
 *
 * The routing/fallover audit found it is a clean seam -- it calls the canonical
 * `resolveRoute` rather than reimplementing resolution, so the simulator and
 * live dispatch cannot disagree. That property had NO test. These pin it,
 * because it is exactly what a well-meaning change breaks: the tempting
 * "improvement" is to compute a friendlier answer in the handler, and the
 * moment that happens the operator is shown a route the router would not take.
 *
 * Two deliberate choices:
 *
 * 1. The catalogue is stubbed, so a test can put a model IN or OUT of it and
 *    the two availability reasons stay distinguishable. Unstubbed, the handler
 *    builds the real catalogue on every call (~70s for this file) and the
 *    `not_in_catalog` case cannot be arranged at all.
 * 2. Every equality assertion first proves the arrangement took effect. An
 *    equality pin over two empty `dropped` arrays is the vacuous pass, and it
 *    is indistinguishable from success.
 *
 * NOT covered here, by design: whether the reported reason is the RIGHT one
 * when a model is both operator-ignored and catalogue-missing. That ordering
 * (divergence D9 in the routing map) is a flow property and is owned by the W6
 * whole-flow scenario. This file pins only that the simulator reports FAITHFULLY
 * whatever the router decided.
 */

const loadModelCatalog = vi.fn();

vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } =
  await import("../../player-one-db/database.js");
const { createProject, updateProject } = await import("../../projects/store.js");
const { writeAccountPool } = await import("../../agents/routing/pools-store.js");
const { setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
const { flushRouterCaches, resolveRoute } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { loadConfig } = await import("../../config/config.js");
const { routingHandlers } = await import("./routing.js");

type RespondCall = [boolean, unknown?, unknown?];

type SimulatedRoute = {
  primary: { provider: string; model: string };
  fallbacks: string[];
  source: string;
  poolId?: string;
  poolSource?: string;
  dropped?: Array<{ ref: string; reason: string; wasPrimary?: boolean }>;
};

/** In the stubbed catalogue. */
const KNOWN_A = "anthropic/claude-test-opus";
const KNOWN_B = "openai/gpt-test-4";
/** Deliberately absent from the stubbed catalogue. */
const UNKNOWN = "kimi/k3";

function catalogueOf(refs: string[]) {
  return refs.map((ref) => {
    const slash = ref.indexOf("/");
    return {
      provider: ref.slice(0, slash),
      id: ref.slice(slash + 1),
      contextWindow: 200_000,
      input: ["text"],
    };
  });
}

async function simulate(context: Record<string, unknown>): Promise<SimulatedRoute> {
  const respond = vi.fn();
  await routingHandlers["routing.test"]({
    params: { context },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "routing.test" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as RespondCall;
  expect(ok).toBe(true);
  return (payload as { route: SimulatedRoute }).route;
}

function chainOf(route: SimulatedRoute): string[] {
  return [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks];
}

describe("routing.test simulator", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-simulate-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    // Connect the providers the stubbed catalogue's models are on, in this test's
    // own providers.db: the router keeps only connected providers' rows.
    for (const id of ["anthropic", "openai"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(catalogueOf([KNOWN_A, KNOWN_B]));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("answers with the canonical resolver, not a reimplementation", async () => {
    writeRoutingTable({ default: { models: [KNOWN_A, KNOWN_B] } });
    setModelIgnored(KNOWN_A, true);

    const context = { agentId: "simulator-probe" };
    const simulated = await simulate(context);
    // The same question asked directly of the router the runtime dispatches
    // through. Both sides read the same config and the same stores, so any
    // difference is the handler doing its own thinking.
    const canonical = resolveRoute({ cfg: loadConfig(), context });

    // Prove the arrangement bit before trusting the comparison.
    expect(simulated.dropped ?? []).not.toHaveLength(0);
    expect((simulated.dropped ?? []).map((entry) => entry.ref)).toContain(KNOWN_A);

    expect(simulated.primary).toEqual(canonical.primary);
    expect(simulated.fallbacks).toEqual(canonical.fallbacks);
    expect(simulated.source).toEqual(canonical.source);
    expect(simulated.dropped ?? []).toEqual(canonical.dropped ?? []);
  });

  it("keeps the availability reasons distinguishable", async () => {
    // These are different facts wearing one table: `operator_ignored` is
    // intent and a hard block, `not_in_catalog` is a model the instance cannot
    // dispatch at all. The operator asked WHY, so collapsing them to "missing"
    // would strip the only actionable half of the answer. (Since #496 the
    // ignore carries its own reason rather than the generic flag.)
    writeRoutingTable({ default: { models: [KNOWN_A, UNKNOWN, KNOWN_B] } });
    setModelIgnored(KNOWN_A, true);

    const simulated = await simulate({ agentId: "simulator-probe" });
    const byRef = new Map((simulated.dropped ?? []).map((entry) => [entry.ref, entry.reason]));

    expect(byRef.get(KNOWN_A)).toBe("operator_ignored");
    expect(byRef.get(UNKNOWN)).toBe("not_in_catalog");
    expect(chainOf(simulated)).toEqual([KNOWN_B]);
  });

  it("marks a dropped PRIMARY as such, so the operator sees which one it was", async () => {
    writeRoutingTable({ default: { models: [KNOWN_A, KNOWN_B] } });
    setModelIgnored(KNOWN_A, true);

    const simulated = await simulate({ agentId: "simulator-probe" });

    // `wasPrimary` is the difference between "a fallback was filtered" and
    // "the model you chose is not the one that will answer".
    const entry = (simulated.dropped ?? []).find((row) => row.ref === KNOWN_A);
    expect(entry?.wasPrimary).toBe(true);
  });

  it("honours the simulated context, so a rule keyed on it actually matches", async () => {
    writeRoutingTable({
      default: { models: [KNOWN_B] },
      rules: [
        {
          id: "agent-pin",
          when: [{ provider: "agent", value: "pinned-agent" }],
          use: { models: [KNOWN_A] },
        },
      ],
    });

    const matched = await simulate({ agentId: "pinned-agent" });
    const unmatched = await simulate({ agentId: "some-other-agent" });

    expect(matched.source).toBe("rule");
    expect(chainOf(matched)).toEqual([KNOWN_A]);
    // The negative half matters more: a handler that ignored the context
    // entirely would still pass the positive assertion by accident.
    expect(unmatched.source).not.toBe("rule");
    expect(chainOf(unmatched)).toEqual([KNOWN_B]);
  });

  it("discards a blank context field instead of carrying whitespace into a rule", async () => {
    writeRoutingTable({
      default: { models: [KNOWN_B] },
      rules: [
        {
          id: "agent-any",
          when: [{ provider: "agent", op: "matches", value: ".*" }],
          use: { models: [KNOWN_A] },
        },
      ],
    });

    // `sanitizeContext` trims and drops empties. Without it a whitespace
    // agentId travels as a present-but-blank value and a permissive rule
    // catches a caller who supplied nothing at all.
    const blank = await simulate({ agentId: "   " });

    expect(blank.source).not.toBe("rule");
    expect(chainOf(blank)).toEqual([KNOWN_B]);
  });

  it("applies a project's default pool via explicit projectId or single-project agent derivation", async () => {
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    try {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
      const localOne = createProject({ name: "Example Org" });
      const otherProject = createProject({ name: "Other Project" });
      updateProject(localOne.id, { defaultPoolId: "g1", allowedPools: ["g1"] });
      const insertLink = getPlayerOneDb().prepare(
        `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
         VALUES (?, 'agent', ?, ?, 'read_write')`,
      );
      const now = new Date().toISOString();
      insertLink.run(localOne.id, "local-lead", now);
      insertLink.run(localOne.id, "multi-agent", now);
      insertLink.run(otherProject.id, "multi-agent", now);

      // Single-project agent derives its project automatically when projectId is omitted.
      const derived = await simulate({ agentId: "local-lead" });
      expect(derived.poolId).toBe("g1");
      expect(derived.poolSource).toBe("project");

      // Multi-project agent does not guess without projectId, and resolves to G1 when projectId is passed.
      const ambiguous = await simulate({ agentId: "multi-agent" });
      expect(ambiguous.poolId).not.toBe("g1");
      expect(ambiguous.poolSource).toBe("default");

      const explicit = await simulate({ agentId: "multi-agent", projectId: localOne.id });
      expect(explicit.poolId).toBe("g1");
      expect(explicit.poolSource).toBe("project");
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
    }
  });
});
