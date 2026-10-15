import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../../test-utils/env.js";

const envSnapshot = captureEnv([
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
]);
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

// Imported through the PUBLIC plugin-sdk barrel, not the implementation module,
// and with nothing mocked. The orchestrator's gate reaches these two functions
// across exactly this seam, and it fails OPEN by design -- so if the barrel ever
// stopped exporting `resolveProviderCapacity`, or `loadAuthProfileStore` changed
// the shape it returns, the gate would silently stop holding and the outage
// behaviour would come back with every unit test still green. This test is the
// thing that fails instead.
const { loadAuthProfileStore, resolveProviderCapacity } = await import("../../plugin-sdk/provider-auth.js");

const NOW = 1_700_000_000_000;

describe("provider capacity over a real auth-profiles.json", () => {
  let tempDir: string;
  let agentDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "provider-capacity-"));
    agentDir = path.join(tempDir, "agents", "main", "agent");
    await fs.mkdir(agentDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  afterAll(() => {
    envSnapshot.restore();
  });

  // Mirrors the real on-disk shape: profiles keyed `<provider>:<slot>`, with
  // cooldown state in a sibling `usageStats` map rather than on the profile.
  async function writeStore(
    profiles: Record<string, { provider: string }>,
    usageStats: Record<string, unknown> = {},
  ): Promise<void> {
    const store = {
      version: 1,
      profiles: Object.fromEntries(
        Object.entries(profiles).map(([id, spec]) => [
          id,
          { type: "api_key", provider: spec.provider, key: "test-key" }, // secret-scan-ok: test fixture
        ]),
      ),
      usageStats,
    };
    await fs.writeFile(path.join(agentDir, "auth-profiles.json"), `${JSON.stringify(store)}\n`);
  }

  it("reads capacity from the file the gateway actually writes", async () => {
    await writeStore({
      "anthropic:default": { provider: "anthropic" },
      "openai-codex:default": { provider: "openai-codex" },
    });

    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(Object.keys(store.profiles)).toHaveLength(2);
    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
  });

  it("reports exhausted with the soonest reset when every account on disk is cooled", async () => {
    await writeStore(
      {
        "anthropic:default": { provider: "anthropic" },
        "openai-codex:default": { provider: "openai-codex" },
      },
      {
        "anthropic:default": { usageCooldownUntil: NOW + 600_000, usageCooldownReason: "5h-limit" },
        "openai-codex:default": {
          usageCooldownUntil: NOW + 120_000,
          usageCooldownReason: "weekly-limit",
        },
      },
    );

    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({
      status: "exhausted",
      retryAt: NOW + 120_000,
    });
  });

  it("returns to available as soon as one account on disk is free", async () => {
    await writeStore(
      {
        "anthropic:default": { provider: "anthropic" },
        "openai-codex:default": { provider: "openai-codex" },
      },
      { "anthropic:default": { usageCooldownUntil: NOW + 600_000 } },
    );

    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
  });

  // The false-positive direction, which is the dangerous one: a gate that
  // reported exhaustion on an instance with no configured accounts would freeze
  // every job on that instance forever.
  it("never holds on a store with no profiles", async () => {
    await writeStore({});

    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(resolveProviderCapacity({ store, now: NOW })).toEqual({ status: "available" });
  });
});
