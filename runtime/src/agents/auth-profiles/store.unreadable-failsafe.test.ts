// Fail-safe regression tests for the auth-store loader and writers: a PRESENT
// but unreadable/corrupt auth-profiles.json must NEVER be coerced to an empty
// store (which silently wipes every credential) and must NEVER be overwritten
// with empty (which destroys it permanently). Only a genuinely absent file
// collapses to an empty store. See store.ts readAuthStoreFileStrict.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORE_VERSION } from "./constants.js";
import type { AuthProfileStore } from "./types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_: AuthProfileStore) => false),
}));

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const {
  loadAuthProfileStore,
  ensureAuthProfileStore,
  getAuthStoreLoadError,
  clearRuntimeAuthProfileStoreSnapshots,
  updateAuthProfileStoreWithLock,
  withAuthProfileStoreLock,
} = await import("./store.js");
const { upsertAuthProfileWithLock } = await import("./upsert-with-lock.js");

const CORRUPT = "{ not valid json";
const GOOD = `${JSON.stringify({
  version: AUTH_STORE_VERSION,
  profiles: { "openai:default": { type: "api_key", provider: "openai", key: "sk-good" } },
})}\n`;

describe("auth store unreadable fail-safe", () => {
  let agentDir: string;
  let authPath: string;
  const prevEnv: Record<string, string | undefined> = {};

  // Force per-agent resolution so the loaders read our temp dir, not the HOME
  // canonical store. Scoped to each test (set here, restored in afterEach) so it
  // never leaks into sibling test files sharing the worker process.
  const setEnv = (key: string, value: string) => {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  };

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-auth-failsafe-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    setEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    setEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    setEnv("PI_CODING_AGENT_DIR", agentDir);
    mocks.syncExternalCliCredentials.mockClear();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("returns an empty store and records a load error on a corrupt file, without overwriting it", () => {
    fs.writeFileSync(authPath, CORRUPT, "utf8");
    const before = fs.readFileSync(authPath, "utf8");

    const store = loadAuthProfileStore();

    expect(store.profiles).toEqual({});
    const err = getAuthStoreLoadError();
    expect(err?.code).toBe("EJSONPARSE");
    // The corrupt file is preserved byte-for-byte (never blanked).
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
    // The unreadable path returns before any external-cli sync/write-back.
    expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
  });

  it("ensureAuthProfileStore (agent loader) also returns empty + records the error, no write-back", () => {
    fs.writeFileSync(authPath, CORRUPT, "utf8");
    const before = fs.readFileSync(authPath, "utf8");

    const store = ensureAuthProfileStore(agentDir);

    expect(store.profiles).toEqual({});
    expect(getAuthStoreLoadError(agentDir)?.code).toBe("EJSONPARSE");
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });

  it("clears the recorded load error once the file is readable again", () => {
    fs.writeFileSync(authPath, CORRUPT, "utf8");
    loadAuthProfileStore();
    expect(getAuthStoreLoadError()).toBeDefined();

    fs.writeFileSync(authPath, GOOD, "utf8");
    const store = loadAuthProfileStore();

    expect(getAuthStoreLoadError()).toBeUndefined();
    expect(store.profiles["openai:default"]).toMatchObject({ key: "sk-good" });
  });

  it("treats a genuinely absent file as an empty store with no load error", () => {
    // No file written.
    const store = loadAuthProfileStore();
    expect(store.profiles).toEqual({});
    expect(getAuthStoreLoadError()).toBeUndefined();
  });

  it("does not create an empty auth store before or while acquiring the mutation lock", async () => {
    expect(fs.existsSync(authPath)).toBe(false);

    await withAuthProfileStoreLock({
      agentDir,
      task: async () => {
        expect(fs.existsSync(authPath)).toBe(false);
      },
    });

    expect(fs.existsSync(authPath)).toBe(false);
  });

  it("upsertAuthProfileWithLock refuses to overwrite a present-but-corrupt store", async () => {
    fs.writeFileSync(authPath, CORRUPT, "utf8");
    const before = fs.readFileSync(authPath, "utf8");

    const result = await upsertAuthProfileWithLock({
      profileId: "openai:default",
      credential: { type: "api_key", provider: "openai", key: "sk-new" },
      agentDir,
    });

    expect(result).toBeNull();
    // The store is untouched -- no clobber of the unreadable file.
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });

  it("reports a locked mutation as unavailable when the store cannot be read", async () => {
    fs.writeFileSync(authPath, CORRUPT, "utf8");
    const before = fs.readFileSync(authPath, "utf8");
    const updater = vi.fn(() => true);

    const result = await updateAuthProfileStoreWithLock({ agentDir, updater });

    expect(result).toBeNull();
    expect(updater).not.toHaveBeenCalled();
    expect(fs.readFileSync(authPath, "utf8")).toBe(before);
  });

  it("reports a locked mutation as unavailable when lock acquisition fails", async () => {
    const blockedParent = path.join(agentDir, "not-a-directory");
    fs.writeFileSync(blockedParent, "block lock path", "utf8");
    const impossibleAgentDir = path.join(blockedParent, "agent");
    const updater = vi.fn(() => true);

    const result = await updateAuthProfileStoreWithLock({
      agentDir: impossibleAgentDir,
      updater,
    });

    expect(result).toBeNull();
    expect(updater).not.toHaveBeenCalled();
  });

  it("upsertAuthProfileWithLock still writes into a readable store (no false positive)", async () => {
    fs.writeFileSync(authPath, GOOD, "utf8");

    const result = await upsertAuthProfileWithLock({
      profileId: "anthropic:default",
      credential: { type: "api_key", provider: "anthropic", key: "sk-anthropic" },
      agentDir,
    });

    expect(result).not.toBeNull();
    const onDisk = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    // Existing profile preserved, new one added.
    expect(onDisk.profiles["openai:default"]).toMatchObject({ key: "sk-good" });
    expect(onDisk.profiles["anthropic:default"]).toMatchObject({ key: "sk-anthropic" });
  });

  it("upsertAuthProfileWithLock creates an absent store only after taking the mutation lock", async () => {
    expect(fs.existsSync(authPath)).toBe(false);

    const result = await upsertAuthProfileWithLock({
      profileId: "openai:default",
      credential: { type: "api_key", provider: "openai", key: "sk-new" },
      agentDir,
    });

    expect(result?.profiles["openai:default"]).toMatchObject({ key: "sk-new" });
    const onDisk = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(onDisk.profiles).toEqual(result?.profiles);
  });

  it("reads a store an older build wrote under the new provider, profile and vault names (ruling 45)", () => {
    // Literal on purpose: the spellings a store written before the rename carries.
    const older = {
      version: AUTH_STORE_VERSION,
      profiles: {
        "easy-voice:platform": {
          type: "api_key",
          provider: "easy-voice",
          keyRef: { source: "vault", provider: "easy", id: "groq-item" },
          metadata: { vaultCutover: "easy-vault-v1" },
        },
      },
      order: { "easy-voice": ["easy-voice:platform"] },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(older)}\n`, "utf8");

    const store = loadAuthProfileStore();

    expect(store.profiles).toEqual({
      "player-one-voice:platform": {
        type: "api_key",
        provider: "player-one-voice",
        keyRef: { source: "vault", provider: "player-one", id: "groq-item" },
        metadata: { vaultCutover: "player-one-vault-v1" },
      },
    });
    expect(store.order).toEqual({ "player-one-voice": ["player-one-voice:platform"] });
  });
});
