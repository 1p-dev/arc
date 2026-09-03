import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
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
 *
 * AND SCALED BY THE LANE'S MULTIPLIER (#692). This is the one test in the tree
 * that measures its own cost, so it is also the calibration: inside a full
 * battery on 2026-09-03 it read 24,435 ms on the 6-core dev box and 60,123 ms
 * on the 4-vCPU hosted runner, at the same sha. The 60s budget therefore failed
 * every CI battery while the graph was healthy. Scaled by the runtime lanes'
 * factor of 3 it is 180s on a runner: the same relative headroom over the
 * healthy reading that 60s has over 24s locally, and still far below a return
 * of the 183s defect, which on that runner would cost several times as much
 * again. Unset, the scale is 1 and this budget is exactly what it was.
 */
const RESOLUTION_BUDGET_MS = scaleTestTimeout(60_000);

describe("provider runtime resolution cost", () => {
  it("resolves the anthropic provider plugin without loading a heavy graph", () => {
    const startedAt = performance.now();
    const plugin = resolveProviderRuntimePlugin({ provider: "anthropic" });
    const elapsedMs = performance.now() - startedAt;

    console.error(
      `[probe] resolveProviderRuntimePlugin(anthropic) took ${elapsedMs.toFixed(1)}ms` +
        ` (budget ${RESOLUTION_BUDGET_MS}ms)`,
    );

    expect(plugin).toBeDefined();
    expect(elapsedMs).toBeLessThan(RESOLUTION_BUDGET_MS);
  });
});
