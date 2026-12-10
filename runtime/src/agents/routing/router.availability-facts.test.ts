import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";

/**
 * Three different facts live in the `routing_unavailable` table and one reader
 * merges them:
 *
 *   `model_not_found`   a cache of ONE past dispatch. Self-clearing, has been
 *                       wrong before, and is deliberately retried as a last
 *                       resort rather than letting a stale row kill a run.
 *   `not_in_catalog`    the instance cannot dispatch this model at all.
 *   `operator_ignored`  intent. A hard block that survives catalogue changes.
 *
 * `readUnavailableModelKeys` returns all three; `readRetryableUnavailableModelKeys`
 * returns only the first. The distinction is preserved ONLY by each caller
 * picking the right reader, which is the divergence the routing/fallover map
 * records as D7 -- there is nothing in the type system stopping the wrong one.
 *
 * The pair of tests below is the behavioural consequence, and they are written
 * as a pair on purpose: the two models reach the resolved route with the SAME
 * drop reason (`flagged_unavailable`) and get OPPOSITE restore outcomes,
 * decided entirely by the reason stored underneath. A change that starts
 * reading the merging function would make an operator's deliberate block
 * silently dispatchable, and nothing else in the suite would notice.
 */

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { flushRouterCaches, markRouteModelUnavailable, primeRouterCatalog, resolveRoute } = await import("./router.js");
const { closeRoutingStore, setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } = await import("./store.js");
const { setProvidersDbPathForTests, upsertProvider } = await import("../providers/store.js");

const QUARANTINED = "anthropic/claude-test-opus";
const HEALTHY = "openai/gpt-test-4";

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

function catalogueRows() {
  return [
    { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"] },
    { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"] },
  ];
}

function chainOf(route: { primary?: { provider: string; model: string }; fallbacks: string[] }) {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

describe("the three availability facts behind one table", () => {
  let root: string;

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "router-availability-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(catalogueRows());
    // Prime so both models are KNOWN. Without this they would drop as
    // `not_in_catalog` and neither branch under test would be reached.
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

  it("restores a model_not_found model at the BACK when the chain would collapse", async () => {
    writeRoutingTable({ default: { models: [QUARANTINED] } });
    // Dispatch feedback: one provider said it does not have this model.
    markRouteModelUnavailable("anthropic", "claude-test-opus");
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: {} });

    // The flag is a cache of one past dispatch and has been wrong before, so a
    // chain that lost every entry gets it back rather than the run dying with
    // "No working model is configured".
    expect(route.restoredQuarantined ?? []).toContain(QUARANTINED);
    expect(chainOf(route)).toContain(QUARANTINED);
    // Restored at the BACK: healthy models stay preferred.
    expect(chainOf(route).indexOf(QUARANTINED)).toBe(chainOf(route).length - 1);
  });

  it("NEVER restores an operator-ignored model, even when the chain collapses", async () => {
    writeRoutingTable({ default: { models: [QUARANTINED] } });
    // Same model, same collapse, same drop reason on the route -- but the
    // stored reason is intent rather than a guess.
    setModelIgnored(QUARANTINED, true);
    flushRouterCaches();
    await primeRouterCatalog(CFG);

    const route = resolveRoute({ cfg: CFG, context: {} });

    expect(route.restoredQuarantined ?? []).not.toContain(QUARANTINED);
    expect(chainOf(route)).not.toContain(QUARANTINED);
    // It still reports as dropped -- silently vanishing would be its own bug.
    expect((route.dropped ?? []).map((entry) => entry.ref)).toContain(QUARANTINED);
  });

  it("reports the operator's ignore and the automatic flag as DIFFERENT drop reasons", async () => {
    // Until #496 both collapsed to `flagged_unavailable` and only the store
    // could tell intent from a stale dispatch cache -- which is how a
    // deliberate ignore came to render as "model not found". The route now
    // carries the distinction itself; this pair keeps it that way.
    writeRoutingTable({ default: { models: [QUARANTINED, HEALTHY] } });
    setModelIgnored(QUARANTINED, true);
    flushRouterCaches();
    await primeRouterCatalog(CFG);
    const ignored = resolveRoute({ cfg: CFG, context: {} });

    setModelIgnored(QUARANTINED, false);
    markRouteModelUnavailable("anthropic", "claude-test-opus");
    flushRouterCaches();
    await primeRouterCatalog(CFG);
    const quarantined = resolveRoute({ cfg: CFG, context: {} });

    const reasonFor = (route: typeof ignored) =>
      (route.dropped ?? []).find((entry) => entry.ref === QUARANTINED)?.reason;

    expect(reasonFor(ignored)).toBe("operator_ignored");
    expect(reasonFor(quarantined)).toBe("flagged_unavailable");
  });

  it("shrinks a chain that repeats a model, and reports nothing about it", async () => {
    // Pins current behaviour (routing map, D8): the dedupe in `compileChain`
    // `continue`s before any `dropped` entry is made, so "the route dropped
    // nothing" is not the same claim as "nothing was removed". Recorded so a
    // change here is loud rather than discovered in the field.
    writeRoutingTable({ default: { models: [HEALTHY, HEALTHY, QUARANTINED] } });

    const route = resolveRoute({ cfg: CFG, context: {} });

    expect(chainOf(route)).toEqual([HEALTHY, QUARANTINED]);
    expect(route.dropped ?? []).toHaveLength(0);
  });
});
