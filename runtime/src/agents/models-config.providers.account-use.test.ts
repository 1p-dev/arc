// The auth single-store auto-detects ON from the dev box's real ~/.1p auth-profiles.json; a temp agentDir must not
// read the canonical HOME store. Memoised per process, so set before the first path resolution.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

// Use in Arc (T-1206, #1020 shortcut sweep): the catalogue's provider entry takes its fixed key from the provider's
// accounts (`resolveProviderAuth`, `resolveApiKeyFromProfiles`). An account off in Arc lends it none: the first account
// still used in Arc does, and with none the entry carries neither key.

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };
const KEY_OFF = "chutes-key-of-the-account-off"; // pragma: allowlist secret
const KEY_ON = "chutes-key-of-the-account-on"; // pragma: allowlist secret
const ORIGINAL_VITEST_ENV = process.env.VITEST;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

async function agentDirWith(extra: Record<string, unknown>): Promise<string> {
  const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
  await writeFile(
    join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "chutes:off": { type: "api_key", provider: "chutes", key: KEY_OFF }, // pragma: allowlist secret
        "chutes:on": { type: "api_key", provider: "chutes", key: KEY_ON }, // pragma: allowlist secret
      },
      ...extra,
    }),
    "utf8",
  );
  return agentDir;
}

describe("a catalogue entry's key never comes from an account off in Arc", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
    process.env.NODE_ENV = "test";
  });

  afterAll(() => {
    process.env.VITEST = ORIGINAL_VITEST_ENV;
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it("takes the first account still used in Arc", async () => {
    const providers = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({ arcUse: { "chutes:off": OFF } }),
      env: {},
    });
    expect(providers?.chutes?.apiKey).toBe(KEY_ON);
  });

  it("with every account off, carries neither key", async () => {
    const providers = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({ arcUse: { "chutes:off": OFF, "chutes:on": OFF } }),
      env: {},
    });
    expect(JSON.stringify(providers ?? {})).not.toContain(KEY_OFF);
    expect(JSON.stringify(providers ?? {})).not.toContain(KEY_ON);
  });

  it("with nothing set, takes the first account as before", async () => {
    const providers = await resolveImplicitProvidersForTest({ agentDir: await agentDirWith({}), env: {} });
    expect(providers?.chutes?.apiKey).toBe(KEY_OFF);
  });

  it("respects stored account order and skips operator-disabled, suspended, and cooled accounts", async () => {
    const now = Date.now();
    const future = now + 60 * 60_000;

    // Explicit store.order puts chutes:on first.
    const ordered = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({ order: { chutes: ["chutes:on", "chutes:off"] } }),
      env: {},
    });
    expect(ordered?.chutes?.apiKey).toBe(KEY_ON);

    // Operator-disabled first account is skipped.
    const opDisabled = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({ operatorDisabled: { "chutes:off": { setAt: now - 1_000 } } }),
      env: {},
    });
    expect(opDisabled?.chutes?.apiKey).toBe(KEY_ON);

    // Suspended first account is skipped.
    const suspended = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({
        usageStats: { "chutes:off": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 } },
      }),
      env: {},
    });
    expect(suspended?.chutes?.apiKey).toBe(KEY_ON);

    // Cooled first account is skipped.
    const cooled = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({
        usageStats: { "chutes:off": { usageCooldownUntil: future, usageCooldownReason: "5h-limit", errorCount: 1 } },
      }),
      env: {},
    });
    expect(cooled?.chutes?.apiKey).toBe(KEY_ON);

    // When every account is suspended or cooled, carries neither key.
    const allUnusable = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({
        usageStats: {
          "chutes:off": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 },
          "chutes:on": { cooldownUntil: future, errorCount: 2 },
        },
      }),
      env: {},
    });
    expect(JSON.stringify(allUnusable ?? {})).not.toContain(KEY_OFF);
    expect(JSON.stringify(allUnusable ?? {})).not.toContain(KEY_ON);
  });

  it("openrouter discovery key skips operator-disabled, suspended, and usage-cooled accounts and respects order", async () => {
    const now = Date.now();
    const future = now + 60 * 60_000;
    const KEY_1 = "openrouter-key-first"; // pragma: allowlist secret
    const KEY_2 = "openrouter-key-second"; // pragma: allowlist secret
    const makeDir = async (extra: Record<string, unknown>) => {
      const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
      await writeFile(
        join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openrouter:first": { type: "api_key", provider: "openrouter", key: KEY_1 }, // pragma: allowlist secret
            "openrouter:second": { type: "api_key", provider: "openrouter", key: KEY_2 }, // pragma: allowlist secret
          },
          ...extra,
        }),
        "utf8",
      );
      return agentDir;
    };

    const ordered = await resolveImplicitProvidersForTest({
      agentDir: await makeDir({ order: { openrouter: ["openrouter:second", "openrouter:first"] } }),
      env: {},
    });
    expect(ordered?.openrouter?.apiKey).toBe(KEY_2);

    const suspended = await resolveImplicitProvidersForTest({
      agentDir: await makeDir({
        usageStats: { "openrouter:first": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 } },
      }),
      env: {},
    });
    expect(suspended?.openrouter?.apiKey).toBe(KEY_2);

    const opDisabled = await resolveImplicitProvidersForTest({
      agentDir: await makeDir({ operatorDisabled: { "openrouter:first": { setAt: now - 1_000 } } }),
      env: {},
    });
    expect(opDisabled?.openrouter?.apiKey).toBe(KEY_2);

    const usageCooled = await resolveImplicitProvidersForTest({
      agentDir: await makeDir({
        usageStats: {
          "openrouter:first": { usageCooldownUntil: future, usageCooldownReason: "5h-limit", errorCount: 1 },
        },
      }),
      env: {},
    });
    expect(usageCooled?.openrouter?.apiKey).toBe(KEY_2);
  });

  it("cloudflare-ai-gateway skips off-in-Arc, operator-disabled, suspended, and cooled accounts and respects order", async () => {
    const now = Date.now();
    const future = now + 60 * 60_000;
    const gateway = (key: string, accountId: string) => ({
      type: "api_key",
      provider: "cloudflare-ai-gateway",
      key, // pragma: allowlist secret
      metadata: { accountId, gatewayId: "gateway_1" },
    });
    const makeCfDir = async (extra: Record<string, unknown>) => {
      const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
      await writeFile(
        join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "cloudflare-ai-gateway:off": gateway("cf-key-of-the-account-off", "acct_off"), // pragma: allowlist secret
            "cloudflare-ai-gateway:on": gateway("cf-key-of-the-account-on", "acct_on"), // pragma: allowlist secret
          },
          ...extra,
        }),
        "utf8",
      );
      return agentDir;
    };

    const offInArc = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({ arcUse: { "cloudflare-ai-gateway:off": OFF } }),
      env: {},
    });
    expect(offInArc?.["cloudflare-ai-gateway"]?.apiKey).toBe("cf-key-of-the-account-on"); // pragma: allowlist secret
    expect(offInArc?.["cloudflare-ai-gateway"]?.baseUrl).toContain("acct_on");
    expect(JSON.stringify(offInArc ?? {})).not.toContain("acct_off");

    const opDisabled = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({ operatorDisabled: { "cloudflare-ai-gateway:off": { setAt: now - 1_000 } } }),
      env: {},
    });
    expect(opDisabled?.["cloudflare-ai-gateway"]?.apiKey).toBe("cf-key-of-the-account-on"); // pragma: allowlist secret
    expect(opDisabled?.["cloudflare-ai-gateway"]?.baseUrl).toContain("acct_on");

    const suspended = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({
        usageStats: {
          "cloudflare-ai-gateway:off": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 },
        },
      }),
      env: {},
    });
    expect(suspended?.["cloudflare-ai-gateway"]?.apiKey).toBe("cf-key-of-the-account-on"); // pragma: allowlist secret
    expect(suspended?.["cloudflare-ai-gateway"]?.baseUrl).toContain("acct_on");

    const cooled = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({
        usageStats: { "cloudflare-ai-gateway:off": { cooldownUntil: future, errorCount: 2 } },
      }),
      env: {},
    });
    expect(cooled?.["cloudflare-ai-gateway"]?.apiKey).toBe("cf-key-of-the-account-on"); // pragma: allowlist secret
    expect(cooled?.["cloudflare-ai-gateway"]?.baseUrl).toContain("acct_on");

    const ordered = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({
        order: { "cloudflare-ai-gateway": ["cloudflare-ai-gateway:on", "cloudflare-ai-gateway:off"] },
      }),
      env: {},
    });
    expect(ordered?.["cloudflare-ai-gateway"]?.apiKey).toBe("cf-key-of-the-account-on"); // pragma: allowlist secret
    expect(ordered?.["cloudflare-ai-gateway"]?.baseUrl).toContain("acct_on");

    const allUnusable = await resolveImplicitProvidersForTest({
      agentDir: await makeCfDir({
        usageStats: {
          "cloudflare-ai-gateway:off": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 },
          "cloudflare-ai-gateway:on": { cooldownUntil: future, errorCount: 2 },
        },
      }),
      env: {},
    });
    expect(allUnusable?.["cloudflare-ai-gateway"]).toBeUndefined();
  });
});
