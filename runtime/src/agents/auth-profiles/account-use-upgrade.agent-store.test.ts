import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAgentStoreUpgradesForTests, upgradeAgentStoreOnFirstRead } from "./account-use-upgrade.js";
import { accountUse } from "./account-use.js";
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
