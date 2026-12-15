import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getActiveModelCooldown,
  isProfileModelInCooldown,
  MAX_MODEL_COOLDOWNS_PER_PROFILE,
  pruneModelCooldowns,
} from "./model-cooldowns.js";
import { loadAuthProfileStoreForAgent, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import {
  clearAuthProfileCooldown,
  clearExpiredCooldowns,
  clearProfileModelCooldown,
  recordProfileModelCooldown,
  usageAccountLabel,
} from "./usage.js";
import { isVirtualAccountCredential, sanitizeCredentialVirtualAccountFields } from "./virtual-account-fields.js";

const tempDirs: string[] = [];

function makeTempAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-1-auth-profiles-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("auth-profiles virtual-account schema validation", () => {
  it("persists and reloads valid VirtualAccountFields on ApiKeyCredential", () => {
    const agentDir = makeTempAgentDir();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "default", id: "router-client:cliproxy" },
          accountKind: "subscription",
          servedModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
          servedKinds: ["chat", "image-description", "pdf-reading"],
          wireModelIds: { "claude-opus-5-5": "claude-opus-5-5" },
          display: { email: "claude1@example.com", plan: "max", status: "active" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "deadbeef01234567",
            label: "CLIProxyAPI",
          },
          metadata: { displayName: "Claude 1" },
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    const loaded = loadAuthProfileStoreForAgent(agentDir, { mode: "canonical-no-external-sync", readOnly: true });
    const cred = loaded.profiles["anthropic:via:cliproxy:a1"];
    expect(isVirtualAccountCredential(cred)).toBe(true);
    if (isVirtualAccountCredential(cred)) {
      expect(cred.accountKind).toBe("subscription");
      expect(cred.servedModels).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
      expect(cred.servedKinds).toEqual(["chat", "image-description", "pdf-reading"]);
      expect(cred.via).toEqual({
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "deadbeef01234567",
        label: "CLIProxyAPI",
      });
    }
  });

  it("fails closed to accountKind 'api' when a via credential carries 'api_key' or invalid kind", () => {
    const raw: Record<string, unknown> = {
      type: "api_key",
      provider: "openai",
      accountKind: "api_key",
      servedModels: ["gpt-6", "gpt-6", ""],
      servedKinds: ["chat", "not-a-kind", "embedding"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a2",
        ref: "feedface01234567",
        label: "CLIProxyAPI",
      },
    };
    sanitizeCredentialVirtualAccountFields(raw);
    expect(raw.accountKind).toBe("api");
    expect(raw.servedModels).toEqual(["gpt-6"]);
    expect(raw.servedKinds).toEqual(["chat", "embedding"]);
  });

  it("drops virtual-account fields cleanly when via is malformed", () => {
    const raw: Record<string, unknown> = {
      type: "api_key",
      provider: "anthropic",
      accountKind: "subscription",
      servedModels: ["claude-sonnet-5-5"],
      via: { adapter: "cliproxy" },
    };
    sanitizeCredentialVirtualAccountFields(raw);
    expect(raw.via).toBeUndefined();
    expect(raw.accountKind).toBeUndefined();
    expect(raw.servedModels).toBeUndefined();
  });
});

describe("ProfileUsageStats.modelCooldowns", () => {
  it("records, reads, extends, and prunes expired per-model cooldowns on read and write", async () => {
    const agentDir = makeTempAgentDir();
    // Disk-persisted saves prune expired entries against Date.now(), so anchor the window to the current clock.
    const now = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "default", id: "router-client:cliproxy" },
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    await recordProfileModelCooldown({
      store,
      profileId: "anthropic:via:cliproxy:a1",
      modelId: "Claude-Opus-5-5",
      until: now + 60_000,
      reason: "auth_unavailable",
      traceId: "20261203230000-abcdef0123456789-req-1",
      upstreamError: "503 auth_unavailable",
      now,
      agentDir,
    });

    expect(isProfileModelInCooldown(store, "anthropic:via:cliproxy:a1", "claude-opus-5-5", now + 10_000)).toBe(true);
    expect(isProfileModelInCooldown(store, "anthropic:via:cliproxy:a1", "claude-sonnet-5-5", now + 10_000)).toBe(false);

    // Shorter cooldown does not shorten an already-active longer window.
    await recordProfileModelCooldown({
      store,
      profileId: "anthropic:via:cliproxy:a1",
      modelId: "claude-opus-5-5",
      until: now + 30_000,
      reason: "rate_limit",
      now: now + 5_000,
      agentDir,
    });
    expect(getActiveModelCooldown(store, "anthropic:via:cliproxy:a1", "claude-opus-5-5", now + 5_000)?.until).toBe(
      now + 60_000,
    );

    // Expired entry is pruned in-place on read.
    expect(getActiveModelCooldown(store, "anthropic:via:cliproxy:a1", "claude-opus-5-5", now + 60_001)).toBeUndefined();
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.modelCooldowns).toBeUndefined();
  });

  it("bounds modelCooldowns per profile and prunes expired entries via clearExpiredCooldowns & clearAuthProfileCooldown", async () => {
    const now = 1_700_000_000_000;
    const raw: Record<string, { until: number; reason: string }> = {};
    for (let i = 0; i < MAX_MODEL_COOLDOWNS_PER_PROFILE + 10; i += 1) {
      raw[`model-${i}`] = { until: now + (i + 1) * 1_000, reason: "rate_limit" };
    }
    raw["expired-model"] = { until: now - 1, reason: "rate_limit" };

    const pruned = pruneModelCooldowns(raw, now)!;
    expect(Object.keys(pruned)).toHaveLength(MAX_MODEL_COOLDOWNS_PER_PROFILE);
    expect(pruned["expired-model"]).toBeUndefined();
    // Keeps longest-lived entries.
    expect(pruned[`model-${MAX_MODEL_COOLDOWNS_PER_PROFILE + 9}`]).toBeDefined();

    const agentDir = makeTempAgentDir();
    const liveNow = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": { type: "api_key", provider: "anthropic" },
      },
      usageStats: {
        "anthropic:via:cliproxy:a1": {
          modelCooldowns: {
            "model-a": { until: liveNow + 10_000, reason: "rate_limit" },
            "model-b": { until: liveNow + 90_000, reason: "auth_unavailable" },
          },
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    // clearExpiredCooldowns mutates the in-memory store; on disk model-a is still active at liveNow.
    expect(clearExpiredCooldowns(store, liveNow + 20_000)).toBe(true);
    expect(Object.keys(store.usageStats!["anthropic:via:cliproxy:a1"].modelCooldowns!)).toEqual(["model-b"]);

    // Clearing one model reloads fresh disk state, removing only model-b while keeping still-active model-a.
    await clearProfileModelCooldown({
      store,
      profileId: "anthropic:via:cliproxy:a1",
      modelId: "model-b",
      agentDir,
    });
    expect(Object.keys(store.usageStats!["anthropic:via:cliproxy:a1"].modelCooldowns!)).toEqual(["model-a"]);

    // Clearing without modelId removes all remaining modelCooldowns on the profile.
    await clearProfileModelCooldown({
      store,
      profileId: "anthropic:via:cliproxy:a1",
      agentDir,
    });
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.modelCooldowns).toBeUndefined();

    await recordProfileModelCooldown({
      store,
      profileId: "anthropic:via:cliproxy:a1",
      modelId: "model-c",
      until: liveNow + 30_000,
      reason: "model_cooldown",
      now: liveNow,
      agentDir,
    });
    await clearAuthProfileCooldown({ store, profileId: "anthropic:via:cliproxy:a1", agentDir });
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]?.modelCooldowns).toBeUndefined();
  });

  it("advances lastFailureAt monotonically on a second 429 days after the first", async () => {
    const agentDir = makeTempAgentDir();
    const day1 = Date.now() - 11 * 24 * 60 * 60_000;
    const day12 = Date.now();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:via:cliproxy:a6": { type: "api_key", provider: "openai-codex" },
      },
      usageStats: {
        "openai-codex:via:cliproxy:a6": {
          lastFailureAt: day1,
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    await recordProfileModelCooldown({
      store,
      profileId: "openai-codex:via:cliproxy:a6",
      modelId: "gpt-6.3-astra",
      until: day12 + 4 * 60 * 60_000,
      reason: "model_cooldown",
      now: day12,
      agentDir,
    });
    expect(store.usageStats?.["openai-codex:via:cliproxy:a6"]?.lastFailureAt).toBe(day12);

    // An older timestamp must never move lastFailureAt backward.
    await recordProfileModelCooldown({
      store,
      profileId: "openai-codex:via:cliproxy:a6",
      modelId: "gpt-6.2-sol",
      until: day12 + 4 * 60 * 60_000,
      reason: "model_cooldown",
      now: day12 - 60_000,
      agentDir,
    });
    expect(store.usageStats?.["openai-codex:via:cliproxy:a6"]?.lastFailureAt).toBe(day12);
  });
});

describe("usageAccountLabel for :via: profiles", () => {
  it("formats :via: profiles as '<name> · via <label>' instead of raw 'via:cliproxy:a1'", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          metadata: { displayName: "Claude 1" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "ref1",
            label: "CLIProxyAPI",
          },
        },
        "google-antigravity:via:cliproxy:a8": {
          type: "api_key",
          provider: "google-antigravity",
          display: { email: "ag@example.com" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a8",
            ref: "ref8",
            label: "CLIProxyAPI",
          },
        },
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          expires: Date.now() + 60_000,
        },
      },
    };

    expect(usageAccountLabel(store, "anthropic:via:cliproxy:a1")).toBe("Claude 1 · via CLIProxyAPI");
    expect(usageAccountLabel(store, "google-antigravity:via:cliproxy:a8")).toBe("ag@example.com · via CLIProxyAPI");
    expect(usageAccountLabel(store, "openai-codex:via:cliproxy:a6")).toBe("a6 · via cliproxy");
    expect(usageAccountLabel(store, "anthropic:default")).toBe("default");
  });
});
