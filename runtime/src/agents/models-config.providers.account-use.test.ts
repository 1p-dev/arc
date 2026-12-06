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

async function agentDirWith(arcUse: Record<string, typeof OFF>): Promise<string> {
  const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
  await writeFile(
    join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "chutes:off": { type: "api_key", provider: "chutes", key: KEY_OFF }, // pragma: allowlist secret
        "chutes:on": { type: "api_key", provider: "chutes", key: KEY_ON }, // pragma: allowlist secret
      },
      arcUse,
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
      agentDir: await agentDirWith({ "chutes:off": OFF }),
      env: {},
    });
    expect(providers?.chutes?.apiKey).toBe(KEY_ON);
  });

  it("with every account off, carries neither key", async () => {
    const providers = await resolveImplicitProvidersForTest({
      agentDir: await agentDirWith({ "chutes:off": OFF, "chutes:on": OFF }),
      env: {},
    });
    expect(JSON.stringify(providers ?? {})).not.toContain(KEY_OFF);
    expect(JSON.stringify(providers ?? {})).not.toContain(KEY_ON);
  });

  it("with nothing set, takes the first account as before", async () => {
    const providers = await resolveImplicitProvidersForTest({ agentDir: await agentDirWith({}), env: {} });
    expect(providers?.chutes?.apiKey).toBe(KEY_OFF);
  });
});
