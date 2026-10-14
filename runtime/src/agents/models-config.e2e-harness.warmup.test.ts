import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

/**
 * The control for the plugin-graph warm-up in `models-config.e2e-harness.ts`.
 *
 * Importing that harness registers a `beforeAll` that loads the bundled plugin
 * graph once per fork, so that the 54.3s load (uncontended on the six-core dev
 * box; 87-146s with six forks at once) stops landing inside whichever test
 * reaches the resolver first and blowing its 120s budget. That hook swallows
 * its own errors on purpose -- a broken warm-up must not turn a green file red
 * -- so without this test it could stop working and nothing would say so until
 * the flake came back.
 *
 * The budget is the discriminator, not a performance target. Warm, this call
 * measures 0.03-0.45s; cold it cannot come in under 54s on this box and
 * measured 87-146s under the parallelism the batch actually runs at. 30s sits
 * far enough above the warm reading to ignore any amount of contention and far
 * enough below the cold one that a warm-up which stopped running fails here
 * rather than somewhere else, later, as a timeout.
 */
const WARM_RESOLUTION_BUDGET_MS = scaleTestTimeout(30_000);

describe("models-config harness plugin graph warm-up", () => {
  it("leaves the first implicit-provider resolution of a file already warm", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-models-warmup-pin-"));
    try {
      const startedAt = performance.now();
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      const elapsedMs = performance.now() - startedAt;

      console.error(
        `[warm-up pin] first resolveImplicitProvidersForTest took ${elapsedMs.toFixed(1)}ms` +
          ` (budget ${WARM_RESOLUTION_BUDGET_MS}ms)`,
      );

      expect(providers).toBeDefined();
      expect(elapsedMs).toBeLessThan(WARM_RESOLUTION_BUDGET_MS);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
