import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";

// Per-agent store opt-out so cooldown reads inspect each agent dir under the
// temp PLAYER_ONE_STATE_DIR instead of collapsing to the host's canonical store.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const HOUR = 3_600_000;

const mocks = vi.hoisted(() => ({
  peekProviderUsageSummary: vi.fn(),
  loadProviderUsageSummary: vi.fn(async () => ({ updatedAt: NOW, providers: [] })),
  readCodexCliCredentialsCached: vi.fn(() => null),
  readMiniMaxCliCredentialsCached: vi.fn(() => null),
}));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  peekProviderUsageSummary: mocks.peekProviderUsageSummary,
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

vi.mock("../cli-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli-credentials.js")>()),
  readCodexCliCredentialsCached: mocks.readCodexCliCredentialsCached,
  readMiniMaxCliCredentialsCached: mocks.readMiniMaxCliCredentialsCached,
}));

import { readAccountUsage } from "./account-usage-load.js";

async function writeStore(agentDir: string, store: Record<string, unknown>): Promise<void> {
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`,
    "utf8",
  );
}

function makeSnapshot(profileId: string): ProviderUsageSnapshot {
  return {
    provider: "anthropic",
    displayName: "Claude",
    profileId,
    windows: [{ label: "5h", usedPercent: 100, resetAt: NOW + HOUR }],
    lastSuccessAt: NOW - 60_000,
  };
}

describe("readAccountUsage cooldowns across per-agent auth stores", () => {
  let root: string;
  let savedSingleStore: string | undefined;
  let savedStateDir: string | undefined;
  let savedAgentDir: string | undefined;

  beforeEach(async () => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    savedAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "account-usage-multi-agent-"));
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_STATE_DIR = root;
    delete process.env.PLAYER_ONE_AGENT_DIR;
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    mocks.peekProviderUsageSummary.mockReset();
    mocks.readCodexCliCredentialsCached.mockClear();
    mocks.readMiniMaxCliCredentialsCached.mockClear();
  });

  afterEach(async () => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    if (savedAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = savedAgentDir;
    }
    recheckAuthSingleStoreEnabled();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("surfaces a cooldown recorded only in a secondary agent dir without firing external CLI sync", async () => {
    const helperUntil = NOW + 2 * HOUR;
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:default": { type: "token", provider: "anthropic", token: "tkn-main" },
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:helper": { type: "token", provider: "anthropic", token: "tkn-helper" },
      },
      usageStats: {
        "anthropic:helper": {
          usageCooldownUntil: helperUntil,
          usageCooldownReason: "5h-limit",
        },
      },
    });

    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: ["anthropic"],
      providers: [makeSnapshot("anthropic:default"), makeSnapshot("anthropic:helper")],
    });

    const lookup = readAccountUsage({ refresh: [], now: NOW });
    expect(lookup({ id: "anthropic:default", provider: "anthropic" })).toMatchObject({
      reported: true,
      cooldown: null,
    });
    expect(lookup({ id: "anthropic:helper", provider: "anthropic" })).toMatchObject({
      reported: true,
      cooldown: {
        until: new Date(helperUntil).toISOString(),
        reason: "5h-limit",
      },
    });
    expect(mocks.readCodexCliCredentialsCached).not.toHaveBeenCalled();
    expect(mocks.readMiniMaxCliCredentialsCached).not.toHaveBeenCalled();
  });

  it("keeps the later cooldown when two agent dirs both record one for the same profileId", async () => {
    const earlier = NOW + HOUR;
    const later = NOW + 4 * HOUR;
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:shared": { type: "token", provider: "anthropic", token: "tkn-shared" },
      },
      usageStats: {
        "anthropic:shared": {
          usageCooldownUntil: earlier,
          usageCooldownReason: "5h-limit",
        },
      },
    });
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:shared": { type: "token", provider: "anthropic", token: "tkn-shared" },
      },
      usageStats: {
        "anthropic:shared": {
          usageCooldownUntil: later,
          usageCooldownReason: "weekly-limit",
        },
      },
    });

    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: ["anthropic"],
      providers: [makeSnapshot("anthropic:shared")],
    });

    const lookup = readAccountUsage({ refresh: [], now: NOW });
    expect(lookup({ id: "anthropic:shared", provider: "anthropic" })).toMatchObject({
      reported: true,
      cooldown: {
        until: new Date(later).toISOString(),
        reason: "weekly-limit",
      },
    });
  });

  it("shows a hold other than usageCooldownUntil: the latest of cooldownUntil, disabledUntil and a model cooldown", async () => {
    // Relative to the real clock: the store load drops model cooldowns already past it.
    const now = Date.now();
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: {
        "anthropic:held": { type: "token", provider: "anthropic", token: "tkn-held" },
        "anthropic:model-only": { type: "token", provider: "anthropic", token: "tkn-model" },
        "anthropic:free": { type: "token", provider: "anthropic", token: "tkn-free" },
      },
      usageStats: {
        "anthropic:held": {
          usageCooldownUntil: now + HOUR,
          usageCooldownReason: "5h-limit",
          disabledUntil: now + 3 * HOUR,
          disabledReason: "auth",
          modelCooldowns: { "claude-opus": { until: now + 5 * HOUR, reason: "rate_limit" } },
        },
        "anthropic:model-only": {
          modelCooldowns: { "claude-opus": { until: now + 2 * HOUR, reason: "rate_limit" } },
        },
        // Past holds are not holds.
        "anthropic:free": { cooldownUntil: now - HOUR },
      },
    });
    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: ["anthropic"],
      providers: [makeSnapshot("anthropic:held"), makeSnapshot("anthropic:model-only"), makeSnapshot("anthropic:free")],
    });

    const lookup = readAccountUsage({ refresh: [], now });
    expect(lookup({ id: "anthropic:held", provider: "anthropic" })).toMatchObject({
      cooldown: { until: new Date(now + 5 * HOUR).toISOString(), reason: "auth" },
    });
    expect(lookup({ id: "anthropic:model-only", provider: "anthropic" })).toMatchObject({
      cooldown: { until: new Date(now + 2 * HOUR).toISOString(), reason: "rate_limit" },
    });
    expect(lookup({ id: "anthropic:free", provider: "anthropic" })).toMatchObject({ cooldown: null });
  });

  it("ignores a corrupt secondary store without hiding cooldowns from other dirs", async () => {
    const helperUntil = NOW + 3 * HOUR;
    const corruptDir = path.join(root, "agents", "corrupt", "agent");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, "auth-profiles.json"), "{bad-json", "utf8");
    await writeStore(path.join(root, "agents", "helper", "agent"), {
      profiles: {
        "anthropic:helper": { type: "token", provider: "anthropic", token: "tkn-helper" },
      },
      usageStats: {
        "anthropic:helper": {
          usageCooldownUntil: helperUntil,
          usageCooldownReason: "rate-limit-burst",
        },
      },
    });

    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: ["anthropic"],
      providers: [makeSnapshot("anthropic:helper")],
    });

    const lookup = readAccountUsage({ refresh: [], now: NOW });
    expect(lookup({ id: "anthropic:helper", provider: "anthropic" })).toMatchObject({
      reported: true,
      cooldown: {
        until: new Date(helperUntil).toISOString(),
        reason: "rate-limit-burst",
      },
    });
  });
});
