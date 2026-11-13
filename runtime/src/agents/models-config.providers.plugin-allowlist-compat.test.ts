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
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

const CONNECTION_KEY = "fixture-connection-key"; // secret-scan-ok: inert fixture

// Kilo Gateway and Moonshot connected through the credential store, the only
// connection a provider has (plan one-provider-connection, phase 7).
function connectKilocodeAndMoonshot(): string {
  const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "kilocode:default": { type: "api_key", provider: "kilocode", key: CONNECTION_KEY },
        "moonshot:default": { type: "api_key", provider: "moonshot", key: CONNECTION_KEY },
      },
    },
    agentDir,
  );
  return agentDir;
}

describe("implicit provider plugin allowlist compatibility", () => {
  it("keeps bundled implicit providers discoverable when plugins.allow is set", async () => {
    const agentDir = connectKilocodeAndMoonshot();
    const providers = await resolveImplicitProvidersForTest({
      agentDir,
      config: {
        plugins: {
          allow: ["openrouter"],
        },
      },
    });
    expect(providers?.kilocode).toBeDefined();
    expect(providers?.moonshot).toBeDefined();
  });

  it("still honors explicit plugin denies over compat allowlist injection", async () => {
    const agentDir = connectKilocodeAndMoonshot();
    const providers = await resolveImplicitProvidersForTest({
      agentDir,
      config: {
        plugins: {
          allow: ["openrouter"],
          deny: ["kilocode"],
        },
      },
    });
    expect(providers?.kilocode).toBeUndefined();
    expect(providers?.moonshot).toBeDefined();
  });
});
