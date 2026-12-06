import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAgentStoreUpgradesForTests, upgradeAgentStoreOnFirstRead } from "./account-use-upgrade.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { accountUse } from "./account-use.js";
import { resolveAuthProfileOrder } from "./order.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
  setUnmarkedAgentStoreHook,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";

// With per-agent credential stores (`PLAYER_ONE_AUTH_SINGLE_STORE` off) a turn reads its agent's own store merged over
// the main one (`store.ts` `loadEnsuredAuthProfileStore`). The account-use upgrade reaches such a store lazily, on the
// first read that finds it unmarked, never by walking agents (Use in Arc, T-1206): an agent's own Kimi account keeps
// unattended work once step 7 reads the switch.

// Antigravity's "Use in Arc" default is off in its catalogue file (#1017, `google-antigravity.jsonc` `account`); given
// here as that file gives it, so the proof stands with or without #1017 merged beside it.
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "google-antigravity"
        ? { ...actual.curatedProviderAccount(provider), arcUseDefault: "off" }
        : actual.curatedProviderAccount(provider),
  };
});

const VIA = (provider: string, prefix: string) => ({
  type: "api_key",
  provider,
  key: `test-router-client-${prefix}`, // secret-scan-ok -- test fixture
  accountKind: "subscription",
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix, ref: `auth-${prefix}`, label: "CLIProxyAPI" },
});

/** An install's four existing accounts, none with a Use in Arc setting (the Arc lead's proof for #1021). */
const FOUR_ACCOUNTS = {
  version: 1,
  profiles: {
    "anthropic:key": { type: "api_key", provider: "anthropic", key: "test-anthropic-key" }, // secret-scan-ok
    "openai-codex:default": {
      type: "oauth",
      provider: "openai-codex",
      access: "test-codex-access", // secret-scan-ok
      refresh: "test-codex-refresh", // secret-scan-ok
      expires: Date.parse("2027-12-01T00:00:00.000Z"),
    },
    "anthropic:via:cliproxy:a1": VIA("anthropic", "a1"),
    "google-antigravity:via:cliproxy:a8": VIA("google-antigravity", "a8"),
  },
  order: { anthropic: ["anthropic:key", "anthropic:via:cliproxy:a1"] },
};

describe("an agent's own credential store", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-use-agent-store-"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "kimi:agent": { type: "api_key", provider: "kimi", key: "test-key" } }, // secret-scan-ok
      }),
    );
    resetAgentStoreUpgradesForTests();
  });

  afterEach(() => {
    setUnmarkedAgentStoreHook();
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("is read for turns, and without the hook its Kimi account reads off for unattended work", () => {
    const merged = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(merged.profiles["kimi:agent"]).toBeDefined();
    expect(accountUse(merged, "kimi:agent", "unattended")?.allowed).toBe(false);
  });

  it("is upgraded on its first read: the turn sees unattended work on, and the store is recorded once", async () => {
    const persist = vi.fn(async () => undefined);
    setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params, { persist }));
    const merged = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(accountUse(merged, "kimi:agent", "unattended")?.allowed).toBe(true);
    expect(merged.unattendedUse?.["kimi:agent"]?.by).toBe("upgrade");
    ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(agentDir);
  });

  it("writes the mark and the records into the agent's own file through the locked writer", async () => {
    setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params));
    ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    await vi.waitFor(() => {
      const onDisk = JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8")) as AuthProfileStore;
      expect(onDisk.accountUseSince).toBeTypeOf("number");
      expect(onDisk.unattendedUse?.["kimi:agent"]).toMatchObject({ allowed: true, by: "upgrade" });
    });
  });

  it("is upgraded on read from the secrets runtime's frozen snapshot too, as a running gateway reads it", () => {
    const persist = vi.fn(async () => undefined);
    setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params, { persist }));
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: { version: 1, profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } } },
      }, // secret-scan-ok
      {
        agentDir,
        store: { version: 1, profiles: { "kimi:agent": { type: "api_key", provider: "kimi", key: "test-key" } } }, // secret-scan-ok
      },
    ]);
    const merged = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(merged.profiles["anthropic:default"]).toBeDefined();
    expect(accountUse(merged, "kimi:agent", "unattended")?.allowed).toBe(true);
    expect(persist).toHaveBeenCalledWith(agentDir);
  });

  it("holding four existing accounts, read before its upgrade has run: the three still work, Antigravity alone is off", () => {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(FOUR_ACCOUNTS));
    // The base: the same accounts as the store held them before any upgrade.
    const base = structuredClone(FOUR_ACCOUNTS) as unknown as AuthProfileStore;
    const baseOrder = {
      anthropic: resolveAuthProfileOrder({ store: base, provider: "anthropic" }),
      codex: resolveAuthProfileOrder({ store: base, provider: "openai-codex" }),
    };
    const persist = vi.fn(async () => undefined);
    setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params, { persist }));
    const read = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(persist).toHaveBeenCalledWith(agentDir);
    expect(read.arcUse?.["google-antigravity:via:cliproxy:a8"]).toMatchObject({ allowed: false, by: "upgrade" });
    for (const id of ["anthropic:key", "openai-codex:default", "anthropic:via:cliproxy:a1"]) {
      expect(accountUsableInArc(read, id)).toBe(true);
    }
    expect(accountUsableInArc(read, "google-antigravity:via:cliproxy:a8")).toBe(false);
    expect(resolveAuthProfileOrder({ store: read, provider: "anthropic" })).toEqual(baseOrder.anthropic);
    expect(resolveAuthProfileOrder({ store: read, provider: "openai-codex" })).toEqual(baseOrder.codex);
    expect(baseOrder.anthropic).toEqual(["anthropic:key", "anthropic:via:cliproxy:a1"]);
    expect(resolveAuthProfileOrder({ store: read, provider: "google-antigravity" })).toEqual([]);
  });

  it("leaves a marked store alone", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "kimi:agent": { type: "api_key", provider: "kimi", key: "k" } }, // secret-scan-ok
      accountUseSince: 1,
    };
    const persist = vi.fn(async () => undefined);
    upgradeAgentStoreOnFirstRead({ agentDir, store }, { persist });
    expect(store.unattendedUse).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });
});
