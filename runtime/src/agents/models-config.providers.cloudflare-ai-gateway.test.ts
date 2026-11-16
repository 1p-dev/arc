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
import { resolveCloudflareAiGatewayBaseUrl } from "./cloudflare-ai-gateway.js";
import { NON_ENV_SECRETREF_MARKER } from "./model-auth-markers.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

describe("cloudflare-ai-gateway profile provenance", () => {
  it("registers nothing on a profile whose key only references the environment, plaintext beside it or not", async () => {
    // Operator, 2026-11-13: the reference wins over the plain value, and such a
    // profile is no connection, so the store drops it on load.
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["CLOUDFLARE_AI_GATEWAY_API_KEY"]);
    delete process.env.CLOUDFLARE_AI_GATEWAY_API_KEY;

    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cloudflare-ai-gateway:default": {
              type: "api_key",
              provider: "cloudflare-ai-gateway",
              key: "sk-runtime-cloudflare",
              keyRef: { source: "env", provider: "default", id: "CLOUDFLARE_AI_GATEWAY_API_KEY" },
              metadata: {
                accountId: "acct_123",
                gatewayId: "gateway_456",
              },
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
      expect(providers?.["cloudflare-ai-gateway"]).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("uses non-env marker for non-env keyRef cloudflare profiles", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cloudflare-ai-gateway:default": {
              type: "api_key",
              provider: "cloudflare-ai-gateway",
              key: "sk-runtime-cloudflare",
              keyRef: { source: "file", provider: "vault", id: "/cloudflare/apiKey" },
              metadata: {
                accountId: "acct_123",
                gatewayId: "gateway_456",
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["cloudflare-ai-gateway"]?.apiKey).toBe(NON_ENV_SECRETREF_MARKER);
  });

  it("keeps Cloudflare gateway metadata and apiKey from the same auth profile", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cloudflare-ai-gateway:key-only": {
              type: "api_key",
              provider: "cloudflare-ai-gateway",
              key: "sk-first",
            },
            "cloudflare-ai-gateway:gateway": {
              type: "api_key",
              provider: "cloudflare-ai-gateway",
              key: "sk-second",
              metadata: {
                accountId: "acct_456",
                gatewayId: "gateway_789",
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir });
    expect(providers?.["cloudflare-ai-gateway"]?.apiKey).toBe("sk-second");
    expect(providers?.["cloudflare-ai-gateway"]?.baseUrl).toBe(
      resolveCloudflareAiGatewayBaseUrl({
        accountId: "acct_456",
        gatewayId: "gateway_789",
      }),
    );
  });

  it("prefers the runtime env marker over stored profile secrets", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const envSnapshot = captureEnv(["CLOUDFLARE_AI_GATEWAY_API_KEY"]);
    process.env.CLOUDFLARE_AI_GATEWAY_API_KEY = "rotated-secret"; // pragma: allowlist secret

    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cloudflare-ai-gateway:default": {
              type: "api_key",
              provider: "cloudflare-ai-gateway",
              key: "stale-stored-secret",
              metadata: {
                accountId: "acct_123",
                gatewayId: "gateway_456",
              },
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
      expect(providers?.["cloudflare-ai-gateway"]?.apiKey).toBe("CLOUDFLARE_AI_GATEWAY_API_KEY");
      expect(providers?.["cloudflare-ai-gateway"]?.baseUrl).toBe(
        resolveCloudflareAiGatewayBaseUrl({
          accountId: "acct_123",
          gatewayId: "gateway_456",
        }),
      );
    } finally {
      envSnapshot.restore();
    }
  });
});
