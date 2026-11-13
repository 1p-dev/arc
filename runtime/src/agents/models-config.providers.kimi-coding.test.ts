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
import { realCatalogue } from "../../test/helpers/models.js";
import { captureEnv } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { buildKimiCodingProvider } from "./models-config.providers.js";

const CONNECTION_KEY = "fixture-kimi-key"; // secret-scan-ok: inert fixture

// Kimi Code is connected through the credential store (the kimi:default
// profile), never a key in the environment (plan one-provider-connection, phase 7).
function connectKimi(): string {
  const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
  saveAuthProfileStore(
    { version: 1, profiles: { "kimi:default": { type: "api_key", provider: "kimi", key: CONNECTION_KEY } } },
    agentDir,
  );
  return agentDir;
}

describe("Kimi implicit provider (#22409)", () => {
  it("should include Kimi when it is connected with an auth profile", async () => {
    const agentDir = connectKimi();
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.kimi).toBeDefined();
    expect(providers?.kimi?.api).toBe("anthropic-messages");
    expect(providers?.kimi?.baseUrl).toBe("https://api.kimi.com/coding/");
  });

  it("should build Kimi provider with anthropic-messages API", () => {
    const provider = buildKimiCodingProvider();
    expect(provider.api).toBe("anthropic-messages");
    expect(provider.baseUrl).toBe("https://api.kimi.com/coding/");
    expect(provider.headers).toEqual({ "User-Agent": "claude-code/0.1.0" });
    expect(provider.models).toBeDefined();
    expect(provider.models.length).toBeGreaterThan(0);
    // The catalogue is Kimi Code's only model source: exactly its dispatchable
    // rows, in catalogue order. Older names (kimi-code, k2p5) are a row's
    // otherIds, never extra model entries.
    const rows = realCatalogue
      .all()
      .filter((model) => model.provider === "kimi" && model.row.api !== undefined)
      .map((model) => model.id);
    expect(provider.models.map((model) => model.id)).toEqual(rows);
    const spelled = realCatalogue.where(
      "a kimi row with an other id",
      (row) => row.provider === "kimi" && (row.otherIds?.length ?? 0) > 0,
    );
    for (const otherId of spelled.row.otherIds ?? []) {
      expect(provider.models.map((model) => model.id)).not.toContain(otherId);
    }
  });

  it("should not include Kimi on KIMI_API_KEY alone: a key in the environment is no connection", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["KIMI_API_KEY"]);
    process.env.KIMI_API_KEY = "test-key"; // secret-scan-ok: inert fixture

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.kimi).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("uses explicit legacy kimi-coding baseUrl when provided", async () => {
    const agentDir = connectKimi();
    const providers = await resolveImplicitProvidersForTest({
      agentDir,
      explicitProviders: {
        "kimi-coding": {
          baseUrl: "https://kimi.example.test/coding/",
          api: "anthropic-messages",
          models: buildKimiCodingProvider().models,
        },
      },
    });
    expect(providers?.kimi?.baseUrl).toBe("https://kimi.example.test/coding/");
  });

  it("merges explicit legacy kimi-coding headers on top of the built-in user agent", async () => {
    const agentDir = connectKimi();
    const providers = await resolveImplicitProvidersForTest({
      agentDir,
      explicitProviders: {
        "kimi-coding": {
          baseUrl: "https://api.kimi.com/coding/",
          api: "anthropic-messages",
          headers: {
            "User-Agent": "custom-kimi-client/1.0",
            "X-Kimi-Tenant": "tenant-a",
          },
          models: buildKimiCodingProvider().models,
        },
      },
    });
    expect(providers?.kimi?.headers).toEqual({
      "User-Agent": "custom-kimi-client/1.0",
      "X-Kimi-Tenant": "tenant-a",
    });
  });
});
