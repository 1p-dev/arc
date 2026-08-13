import { describe, expect, it } from "vitest";
import { resolveProviderRuntimePlugin } from "./provider-runtime.js";

/**
 * Resolving one provider means loading that plugin's whole import graph. When core or
 * the plugin SDK imports an extension, that graph reaches every channel extension, the
 * agent command surface and the embeddings stack: 8,618 modules, which cost 20.7s
 * outside vitest and 183-202s inside it, per fork (measured 2026-08-13).
 *
 * This probe is the timing half of that guard; `plugin-graph-budget.test.ts` is the
 * structural half. A regression here shows up as a multi-minute test file.
 */
describe("provider runtime resolution cost", () => {
  it("resolves the anthropic provider plugin without loading a heavy graph", () => {
    const startedAt = performance.now();
    const plugin = resolveProviderRuntimePlugin({ provider: "anthropic" });
    const elapsedMs = performance.now() - startedAt;

    console.error(`[probe] resolveProviderRuntimePlugin(anthropic) took ${elapsedMs.toFixed(1)}ms`);

    expect(plugin).toBeDefined();
    // Was ~183,000ms with the boundary violations in place. Generous headroom so this
    // fails on a return of the defect, not on a slow box.
    expect(elapsedMs).toBeLessThan(20_000);
  });
});
