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
import { captureEnv } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { buildKilocodeProvider } from "./models-config.providers.js";

const KILOCODE_MODEL_IDS = ["kilo/auto"];
const CONNECTION_KEY = "fixture-kilocode-key"; // secret-scan-ok: inert fixture

describe("Kilo Gateway implicit provider", () => {
  it("should include kilocode when it is connected with an auth profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    saveAuthProfileStore(
      { version: 1, profiles: { "kilocode:default": { type: "api_key", provider: "kilocode", key: CONNECTION_KEY } } },
      agentDir,
    );
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.kilocode).toBeDefined();
    expect(providers?.kilocode?.models?.length).toBeGreaterThan(0);
  });

  it("should not include kilocode on KILOCODE_API_KEY alone: a key in the environment is no connection", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["KILOCODE_API_KEY"]);
    process.env.KILOCODE_API_KEY = "test-key"; // secret-scan-ok: inert fixture

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.kilocode).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("should build kilocode provider with correct configuration", () => {
    const provider = buildKilocodeProvider();
    expect(provider.baseUrl).toBe("https://api.kilo.ai/api/gateway/");
    expect(provider.api).toBe("openai-completions");
    expect(provider.models).toBeDefined();
    expect(provider.models.length).toBeGreaterThan(0);
  });

  it("should include the default kilocode model", () => {
    const provider = buildKilocodeProvider();
    const modelIds = provider.models.map((m) => m.id);
    expect(modelIds).toContain("kilo/auto");
  });

  it("should include the static fallback catalog", () => {
    const provider = buildKilocodeProvider();
    const modelIds = provider.models.map((m) => m.id);
    for (const modelId of KILOCODE_MODEL_IDS) {
      expect(modelIds).toContain(modelId);
    }
    expect(provider.models).toHaveLength(KILOCODE_MODEL_IDS.length);
  });
});
