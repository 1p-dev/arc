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
import { saveAuthProfileStore, upsertAuthProfile } from "./auth-profiles.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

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

describe("Volcengine and BytePlus providers", () => {
  it("includes volcengine-plan when volcengine is connected with an auth profile", async () => {
    const agentDir = connectWithApiKey("volcengine");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    // Per-token Ark has no curated rows until the catalogue carries CNY prices, so only the Coding Plan is listed.
    expect(providers?.volcengine).toBeUndefined();
    expect(providers?.["volcengine-plan"]).toBeDefined();
    expect(providers?.["volcengine-plan"]?.apiKey).toBe(CONNECTION_KEY);
  });

  it("includes byteplus and byteplus-plan when byteplus is connected with an auth profile", async () => {
    const agentDir = connectWithApiKey("byteplus");
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.byteplus).toBeDefined();
    expect(providers?.["byteplus-plan"]).toBeDefined();
    expect(providers?.byteplus?.apiKey).toBe(CONNECTION_KEY);
    expect(providers?.["byteplus-plan"]?.apiKey).toBe(CONNECTION_KEY);
  });

  it("does not include them on their env keys alone: a key in the environment is no connection", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["VOLCANO_ENGINE_API_KEY", "BYTEPLUS_API_KEY"]);
    process.env.VOLCANO_ENGINE_API_KEY = "test-key"; // secret-scan-ok: inert fixture
    process.env.BYTEPLUS_API_KEY = "test-key"; // secret-scan-ok: inert fixture

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["volcengine-plan"]).toBeUndefined();
      expect(providers?.byteplus).toBeUndefined();
      expect(providers?.["byteplus-plan"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("registers no provider when its only profiles reference the environment", async () => {
    // Operator, 2026-11-13: such a profile is no connection; the store drops it on load.
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["VOLCANO_ENGINE_API_KEY", "BYTEPLUS_API_KEY"]);
    delete process.env.VOLCANO_ENGINE_API_KEY;
    delete process.env.BYTEPLUS_API_KEY;

    await upsertAuthProfile({
      profileId: "volcengine:default",
      credential: {
        type: "api_key",
        provider: "volcengine",
        keyRef: { source: "env", provider: "default", id: "VOLCANO_ENGINE_API_KEY" },
      },
      agentDir,
    });
    await upsertAuthProfile({
      profileId: "byteplus:default",
      credential: {
        type: "api_key",
        provider: "byteplus",
        keyRef: { source: "env", provider: "default", id: "BYTEPLUS_API_KEY" },
      },
      agentDir,
    });

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.volcengine).toBeUndefined();
      expect(providers?.["volcengine-plan"]).toBeUndefined();
      expect(providers?.byteplus).toBeUndefined();
      expect(providers?.["byteplus-plan"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });
});
