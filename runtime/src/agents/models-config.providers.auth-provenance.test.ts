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
import { describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { MINIMAX_OAUTH_MARKER, NON_ENV_SECRETREF_MARKER } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

describe("models-config provider auth provenance", () => {
  it("registers no provider on keyRef and tokenRef profiles that only reference the environment", async () => {
    // Operator, 2026-11-13: such a profile is no connection; the store drops it on load.
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["VOLCANO_ENGINE_API_KEY", "TOGETHER_API_KEY"]);
    delete process.env.VOLCANO_ENGINE_API_KEY;
    delete process.env.TOGETHER_API_KEY;
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "volcengine:default": {
              type: "api_key",
              provider: "volcengine",
              keyRef: { source: "env", provider: "default", id: "VOLCANO_ENGINE_API_KEY" },
            },
            "together:default": {
              type: "token",
              provider: "together",
              tokenRef: { source: "env", provider: "default", id: "TOGETHER_API_KEY" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
      // Per-token Ark has no curated rows until the catalogue carries CNY prices, so only the Coding Plan is listed.
      expect(providers?.volcengine).toBeUndefined();
      expect(providers?.["volcengine-plan"]).toBeUndefined();
      expect(providers?.together).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("uses non-env marker for ref-managed profiles even when runtime plaintext is present", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "byteplus:default": {
              type: "api_key",
              provider: "byteplus",
              key: "sk-runtime-resolved-byteplus",
              keyRef: { source: "file", provider: "vault", id: "/byteplus/apiKey" },
            },
            "together:default": {
              type: "token",
              provider: "together",
              token: "tok-runtime-resolved-together",
              tokenRef: { source: "exec", provider: "vault", id: "providers/together/token" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir, env: {} });
    expect(providers?.byteplus?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
    expect(providers?.["byteplus-plan"]?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
    expect(providers?.together?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
  });

  it("keeps the oauth compatibility marker for minimax-portal", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "minimax-portal:default": {
              type: "oauth",
              provider: "minimax-portal",
              access: "access-token",
              refresh: "refresh-token",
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
    expect(providers?.["minimax-portal"]?.apiKey).toBe(MINIMAX_OAUTH_MARKER);
  });
});
