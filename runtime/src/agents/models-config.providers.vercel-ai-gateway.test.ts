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
import { VERCEL_AI_GATEWAY_BASE_URL } from "../../extensions/vercel-ai-gateway/provider-catalog.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { isCuratedChatUnsupported } from "../catalog/curated-models.js";
import { captureEnv } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { NON_ENV_SECRETREF_MARKER } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

const CONNECTION_KEY = "fixture-vercel-gateway-key"; // secret-scan-ok: inert fixture

describe("vercel-ai-gateway provider resolution", () => {
  it("adds the provider with the catalogue's Vercel rows when it is connected with an auth profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "vercel-ai-gateway:default": { type: "api_key", provider: "vercel-ai-gateway", key: CONNECTION_KEY },
        },
      },
      agentDir,
    );
    const providers = await resolveImplicitProvidersForTest({ agentDir });
    const provider = providers?.["vercel-ai-gateway"];
    expect(provider?.apiKey).toBe(CONNECTION_KEY);
    expect(provider?.api).toBe("anthropic-messages");
    expect(provider?.baseUrl).toBe(VERCEL_AI_GATEWAY_BASE_URL);
    // The gateway's decision models (judgement-only rows, chat "unsupported") are the
    // judge's, not the chat provider's: they never appear among its chat models.
    const rows = realCatalogue
      .all()
      .filter((model) => model.provider === "vercel-ai-gateway" && !isCuratedChatUnsupported(model.provider, model.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(
      realCatalogue
        .all()
        .some((model) => model.provider === "vercel-ai-gateway" && isCuratedChatUnsupported(model.provider, model.id)),
    ).toBe(true);
    expect(provider?.models?.map((model) => model.id)).toEqual(rows.map((model) => model.id));
  });

  it("does not add the provider on AI_GATEWAY_API_KEY alone: a key in the environment is no connection", async () => {
    const envSnapshot = captureEnv(["AI_GATEWAY_API_KEY"]);
    process.env.AI_GATEWAY_API_KEY = "vercel-gateway-test-key"; // secret-scan-ok: inert fixture
    try {
      const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["vercel-ai-gateway"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("registers nothing on a profile whose key only references the environment, plaintext beside it or not", async () => {
    // Operator, 2026-11-13: the reference wins over the plain value, and such a
    // profile is no connection, so the store drops it on load.
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["AI_GATEWAY_API_KEY"]);
    delete process.env.AI_GATEWAY_API_KEY;

    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "vercel-ai-gateway:default": {
              type: "api_key",
              provider: "vercel-ai-gateway",
              key: "sk-runtime-vercel",
              keyRef: { source: "env", provider: "default", id: "AI_GATEWAY_API_KEY" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.["vercel-ai-gateway"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("uses non-env marker for non-env keyRef vercel profiles", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "vercel-ai-gateway:default": {
              type: "api_key",
              provider: "vercel-ai-gateway",
              key: "sk-runtime-vercel",
              keyRef: { source: "file", provider: "vault", id: "/vercel/ai-gateway/api-key" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["vercel-ai-gateway"]?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
  });
});
