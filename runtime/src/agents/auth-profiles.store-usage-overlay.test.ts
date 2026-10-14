import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

// Disable the HOME-canonical single-store collapse so resolveAuthStorePath honours
// the per-test temp agentDir (otherwise every read/write hits the real
// ~/.1p store). Set before the first path resolution -- the decision is
// cached per-process.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
}));

vi.mock("./auth-profiles/external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  isProfileInCooldown,
  replaceRuntimeAuthProfileStoreSnapshots,
} = await import("./auth-profiles.js");

const PROFILES = {
  "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-a" },
  "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-b" },
} as const;

function writeDiskStore(authPath: string, usageStats?: AuthProfileStore["usageStats"]): void {
  fs.writeFileSync(
    authPath,
    `${JSON.stringify(
      { version: AUTH_STORE_VERSION, profiles: PROFILES, order: { anthropic: Object.keys(PROFILES) }, usageStats },
      null,
      2,
    )}\n`,
    "utf8",
  );
  // Bump mtime well past any prior value so the mtime-keyed disk cache reloads.
  const bumped = new Date(Date.now() + 5_000);
  fs.utimesSync(authPath, bumped, bumped);
}

/**
 * Regression guard for the secrets-runtime snapshot freezing cooldown state out
 * of view: a cooldown written to disk AFTER the snapshot was activated must still
 * be seen by selection, which reads through `ensureAuthProfileStore`. Without the
 * usageStats overlay the snapshot's (stale, empty) cooldowns win and a benched
 * account keeps being selected -- and a cleared cooldown never recovers.
 */
describe("ensureAuthProfileStore usageStats overlay (live cooldowns over the frozen snapshot)", () => {
  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    vi.clearAllMocks();
    delete process.env.PLAYER_ONE_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
  });

  it("reflects a cooldown written to disk after the snapshot was frozen", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-usage-overlay-set-"));
    try {
      process.env.PLAYER_ONE_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const authPath = path.join(agentDir, "auth-profiles.json");

      // Frozen snapshot captured with NO cooldowns.
      const snapshot: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: structuredClone(PROFILES) as unknown as AuthProfileStore["profiles"],
        order: { anthropic: Object.keys(PROFILES) },
      };
      replaceRuntimeAuthProfileStoreSnapshots([{ store: snapshot }]);

      // A cooldown lands on disk later (e.g. a 5h-limit hit), NOT in the snapshot.
      const until = Date.now() + 60 * 60 * 1000;
      writeDiskStore(authPath, {
        "anthropic:work": { usageCooldownUntil: until, usageCooldownReason: "5h-limit" },
      });

      const store = ensureAuthProfileStore(agentDir);
      expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(until);
      expect(isProfileInCooldown(store, "anthropic:work")).toBe(true);
      expect(isProfileInCooldown(store, "anthropic:default")).toBe(false);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("reflects a cooldown CLEARED on disk after the snapshot was frozen with one", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-usage-overlay-clear-"));
    try {
      process.env.PLAYER_ONE_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const authPath = path.join(agentDir, "auth-profiles.json");

      // Frozen snapshot captured WHILE the account was cooled.
      const snapshot: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: structuredClone(PROFILES) as unknown as AuthProfileStore["profiles"],
        order: { anthropic: Object.keys(PROFILES) },
        usageStats: {
          "anthropic:work": {
            usageCooldownUntil: Date.now() + 60 * 60 * 1000,
            usageCooldownReason: "5h-limit",
          },
        },
      };
      replaceRuntimeAuthProfileStoreSnapshots([{ store: snapshot }]);

      // The cooldown is cleared on disk (operator clears it / it expires).
      writeDiskStore(authPath, {});

      const store = ensureAuthProfileStore(agentDir);
      expect(isProfileInCooldown(store, "anthropic:work")).toBe(false);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
