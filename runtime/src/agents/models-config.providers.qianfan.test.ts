import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

const qianfanApiKeyEnv = ["QIANFAN_API", "KEY"].join("_");
const qianfanTokenPlanApiKeyEnv = ["QIANFAN_TOKEN_PLAN_API", "KEY"].join("_");

describe("Qianfan providers", () => {
  // Per-token Qianfan has no curated rows until the catalogue carries CNY
  // prices, so a key alone writes no empty provider.
  it("lists no per-token qianfan provider while it has no rows", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await withEnvAsync({ [qianfanApiKeyEnv]: "test-key" }, async () => {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(curatedRowsForProvider("qianfan")).toEqual([]);
      expect(providers?.qianfan).toBeUndefined();
    });
  });

  it("includes the Token Plan with its catalogue rows when QIANFAN_TOKEN_PLAN_API_KEY is configured", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await withEnvAsync({ [qianfanTokenPlanApiKeyEnv]: "test-key" }, async () => {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["qianfan-token-plan"]?.apiKey).toBe("QIANFAN_TOKEN_PLAN_API_KEY");
      expect(providers?.["qianfan-token-plan"]?.models?.map((model) => model.id)).toEqual(
        curatedRowsForProvider("qianfan-token-plan").map((row) => row.id),
      );
    });
  });
});
