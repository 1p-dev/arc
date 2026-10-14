// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CHUTES_BASE_URL } from "../../extensions/chutes/provider-catalog.js";
import { resolveOAuthApiKeyMarker } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { resolveImplicitProviders } from "./models-config.providers.js";

const CHUTES_OAUTH_MARKER = resolveOAuthApiKeyMarker("chutes");
const ORIGINAL_VITEST_ENV = process.env.VITEST;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

describe("chutes implicit provider auth mode", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
    process.env.NODE_ENV = "test";
  });

  afterAll(() => {
    process.env.VITEST = ORIGINAL_VITEST_ENV;
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it("auto-loads bundled chutes discovery for env api keys", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const providers = await resolveImplicitProviders({
      agentDir,
      env: {
        CHUTES_API_KEY: "env-chutes-api-key",
      } as NodeJS.ProcessEnv,
    });

    expect(providers?.chutes?.baseUrl).toBe(CHUTES_BASE_URL);
    expect(providers?.chutes?.apiKey).toBe("CHUTES_API_KEY");
  });

  it("keeps api_key-backed chutes profiles on the api-key loader path", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "chutes:default": {
              type: "api_key",
              provider: "chutes",
              key: "chutes-live-api-key", // pragma: allowlist secret
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.chutes?.baseUrl).toBe(CHUTES_BASE_URL);
    expect(providers?.chutes?.apiKey).toBe("chutes-live-api-key");
    expect(providers?.chutes?.apiKey).not.toBe(CHUTES_OAUTH_MARKER);
  });

  it("keeps api_key precedence when oauth profile is inserted first", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "chutes:oauth": {
              type: "oauth",
              provider: "chutes",
              access: "oauth-access-token",
              refresh: "oauth-refresh-token",
              expires: Date.now() + 60_000,
            },
            "chutes:default": {
              type: "api_key",
              provider: "chutes",
              key: "chutes-live-api-key", // pragma: allowlist secret
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.chutes?.baseUrl).toBe(CHUTES_BASE_URL);
    expect(providers?.chutes?.apiKey).toBe("chutes-live-api-key");
    expect(providers?.chutes?.apiKey).not.toBe(CHUTES_OAUTH_MARKER);
  });

  it("keeps api_key precedence when api_key profile is inserted first", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "chutes:default": {
              type: "api_key",
              provider: "chutes",
              key: "chutes-live-api-key", // pragma: allowlist secret
            },
            "chutes:oauth": {
              type: "oauth",
              provider: "chutes",
              access: "oauth-access-token",
              refresh: "oauth-refresh-token",
              expires: Date.now() + 60_000,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.chutes?.baseUrl).toBe(CHUTES_BASE_URL);
    expect(providers?.chutes?.apiKey).toBe("chutes-live-api-key");
    expect(providers?.chutes?.apiKey).not.toBe(CHUTES_OAUTH_MARKER);
  });

  it("uses CHUTES_OAUTH_MARKER only for oauth-backed chutes profiles", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "chutes:default": {
              type: "oauth",
              provider: "chutes",
              access: "oauth-access-token",
              refresh: "oauth-refresh-token",
              expires: Date.now() + 60_000,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.chutes?.baseUrl).toBe(CHUTES_BASE_URL);
    expect(providers?.chutes?.apiKey).toBe(CHUTES_OAUTH_MARKER);
  });
});
