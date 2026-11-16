// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { withEnvAsync } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

const qianfanTokenPlanApiKeyEnv = ["QIANFAN_TOKEN_PLAN_API", "KEY"].join("_");
const CONNECTION_KEY = "fixture-qianfan-key"; // secret-scan-ok: inert fixture

// A provider is connected only through the credential store (plan
// one-provider-connection, phase 7): an api_key profile in the agent dir.
function connectWithApiKey(provider: string): string {
  const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
  saveAuthProfileStore(
    { version: 1, profiles: { [`${provider}:default`]: { type: "api_key", provider, key: CONNECTION_KEY } } },
    agentDir,
  );
  return agentDir;
}

describe("Qianfan providers", () => {
  // Per-token Qianfan has no curated rows until the catalogue carries CNY
  // prices, so a key alone writes no empty provider.
  it("lists no per-token qianfan provider while it has no rows", async () => {
    const agentDir = connectWithApiKey("qianfan");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(curatedRowsForProvider("qianfan")).toEqual([]);
    expect(providers?.qianfan).toBeUndefined();
  });

  it("includes the Token Plan with its catalogue rows when it is connected with an auth profile", async () => {
    const agentDir = connectWithApiKey("qianfan-token-plan");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["qianfan-token-plan"]?.apiKey).toBe(CONNECTION_KEY);
    expect(providers?.["qianfan-token-plan"]?.models?.map((model) => model.id)).toEqual(
      curatedRowsForProvider("qianfan-token-plan").map((row) => row.id),
    );
  });

  it("does not include the Token Plan on its env key alone: a key in the environment is no connection", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await withEnvAsync({ [qianfanTokenPlanApiKeyEnv]: "test-key" }, async () => {
      // secret-scan-ok: inert fixture
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["qianfan-token-plan"]).toBeUndefined();
    });
  });
});
