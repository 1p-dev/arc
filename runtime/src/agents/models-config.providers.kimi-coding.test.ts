import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";
import { buildKimiCodingProvider } from "./models-config.providers.js";

describe("Kimi implicit provider (#22409)", () => {
  it("should include Kimi when KIMI_API_KEY is configured", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "openclaw-test-"));
    const envSnapshot = captureEnv(["KIMI_API_KEY"]);
    process.env.KIMI_API_KEY = "test-key"; // pragma: allowlist secret

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.kimi).toBeDefined();
      expect(providers?.kimi?.api).toBe("anthropic-messages");
      expect(providers?.kimi?.baseUrl).toBe("https://api.kimi.com/coding/");
    } finally {
      envSnapshot.restore();
    }
  });

  it("should build Kimi provider with anthropic-messages API", () => {
    const provider = buildKimiCodingProvider();
    expect(provider.api).toBe("anthropic-messages");
    expect(provider.baseUrl).toBe("https://api.kimi.com/coding/");
    expect(provider.headers).toEqual({ "User-Agent": "claude-code/0.1.0" });
    expect(provider.models).toBeDefined();
    expect(provider.models.length).toBeGreaterThan(0);
    // Curated rows lead (recommended flagship first); the legacy aliases stay
    // dispatchable at the tail for existing pins.
    expect(provider.models[0].id).toBe("kimi-for-coding");
    const ids = provider.models.map((model) => model.id);
    expect(ids).toEqual(expect.arrayContaining(["k3", "k3-256k", "kimi-for-coding-highspeed"]));
    // k3[1m] is Claude Code environment syntax, not a served Kimi Code id, so it
    // is no longer curated; the real 256k row is k3-256k.
    expect(ids).not.toContain("k3[1m]");
    expect(ids).toEqual(expect.arrayContaining(["kimi-code", "k2p5"]));
  });

  it("should not include Kimi when no API key is configured", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "openclaw-test-"));
    const envSnapshot = captureEnv(["KIMI_API_KEY"]);
    delete process.env.KIMI_API_KEY;

    try {
      const providers = await resolveImplicitProvidersForTest({ agentDir });
      expect(providers?.kimi).toBeUndefined();
    } finally {
      envSnapshot.restore();
    }
  });

  it("uses explicit legacy kimi-coding baseUrl when provided", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "openclaw-test-"));
    const envSnapshot = captureEnv(["KIMI_API_KEY"]);
    process.env.KIMI_API_KEY = "test-key";

    try {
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
    } finally {
      envSnapshot.restore();
    }
  });

  it("merges explicit legacy kimi-coding headers on top of the built-in user agent", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "openclaw-test-"));
    const envSnapshot = captureEnv(["KIMI_API_KEY"]);
    process.env.KIMI_API_KEY = "test-key";

    try {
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
    } finally {
      envSnapshot.restore();
    }
  });
});
