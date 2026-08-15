import { describe, expect, it } from "vitest";
import { resolveProviderRuntimePlugin } from "./provider-runtime.js";

/**
 * Resolving one provider means loading that plugin's whole import graph. When core or
 * the plugin SDK imports an extension, that graph reaches every channel extension, the
 * agent command surface and the embeddings stack: 8,618 modules, which cost 20.7s
 * outside vitest and 183-202s inside it, per fork (measured 2026-08-13).
 *
 * This probe is the timing half of that guard; `plugin-graph-budget.test.ts` is the
 * structural half and is the one that pins the module set exactly. A regression here
 * shows up as a multi-minute test file.
 *
 * The budget has to absorb lane contention, because this is wall clock measured inside
 * a shared, non-isolated worker: the same resolution measured 12s run alone and 21.7s
 * in a full `test-parallel` run whose unit lane had grown to ~17 minutes. That is
 * scheduling noise, not a graph regression -- the structural half stayed green
 * throughout. A budget that tracks the healthy number too closely just reports how busy
 * the machine was, which is how this started failing without the code changing.
 *
 * So: keep it far enough above the healthy number to ignore contention, and far enough
 * below the defect to still catch it. Healthy is ~12s, the defect was ~183s, and 60s
 * sits an order of magnitude clear of a return of the defect while tolerating a heavily
 * loaded lane.
 */
const RESOLUTION_BUDGET_MS = 60_000;

describe("provider runtime resolution cost", () => {
  it("resolves the anthropic provider plugin without loading a heavy graph", () => {
    const startedAt = performance.now();
    const plugin = resolveProviderRuntimePlugin({ provider: "anthropic" });
    const elapsedMs = performance.now() - startedAt;

    console.error(`[probe] resolveProviderRuntimePlugin(anthropic) took ${elapsedMs.toFixed(1)}ms`);

    expect(plugin).toBeDefined();
    expect(elapsedMs).toBeLessThan(RESOLUTION_BUDGET_MS);
  });
});
