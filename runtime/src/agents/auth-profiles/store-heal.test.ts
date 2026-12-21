import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { moveIntoPlace } from "../../backup/boot-restore.js";
import {
  recordAccountUsesAtUpgrade,
  upgradeAgentStoreOnFirstRead,
  resetAgentStoreUpgradesForTests,
} from "./account-use-upgrade.js";
import { recordYesForAutomaticUses } from "./account-yes-upgrade.js";
import {
  AUTH_PROFILE_FILENAME,
  AUTH_STORE_ARC_FORMAT,
  CLAUDE_CLI_PROFILE_ID,
  CODEX_CLI_PROFILE_ID,
} from "./constants.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { readAccountPlace } from "./routability.js";
import { healAuthProfileStoreAtPath, undoStrippedChatBillingStampsInStore } from "./store-heal.js";
import {
  getRecordedStoreHealEventsThisBoot,
  isStrippedStoreWithoutSidecar,
  resetStoreHealEventsForTests,
  resolveAuthStoreSidecarPath,
  writeAuthStoreWithSidecarAsync,
  writeAuthStoreWithSidecarSync,
} from "./store-sidecar.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForAgent,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type { AuthProfileStore, MachineSignInCredential } from "./types.js";
import { upsertAuthProfileWithLock } from "./upsert-with-lock.js";

const tempDirs: string[] = [];

function makeTempAgentDir(prefix: string): { root: string; agentDir: string; authPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const agentDir = path.join(root, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, agentDir, authPath: path.join(agentDir, AUTH_PROFILE_FILENAME) };
}

/**
 * Exact replica of a legacy fixed-payload CLI writer (`{version, profiles, order, lastGood, usageStats}`):
 * - drops `arcFormat` and every Arc section (`agentUse`, `arcUse`, `unattendedUse`, `othersUse`,
 *   `accountPlace`, `accountKindPlaces`, `accountYes`, `accountYesSince`, `accountUseSince`,
 *   `operatorDisabled`, `ownerBilling`, `externalCliRemoved`);
 * - drops `type: "machine"` profiles;
 * - optionally refreshes an OAuth token and injects legacy CLI rows.
 */
function runLegacyFixedPayloadWriter(
  authPath: string,
  options: {
    refreshProfileId?: string;
    refreshedAccess?: string;
    injectLegacyCliRows?: boolean;
    resurrectProfile?: { id: string; email: string; accountId?: string };
  } = {},
): void {
  const raw = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
  const rawProfiles = (raw.profiles && typeof raw.profiles === "object" ? raw.profiles : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const legacyProfiles: Record<string, Record<string, unknown>> = {};
  for (const [id, cred] of Object.entries(rawProfiles)) {
    if (cred?.type === "machine") {
      continue;
    }
    legacyProfiles[id] = { ...cred };
  }
  if (options.refreshProfileId && legacyProfiles[options.refreshProfileId]) {
    legacyProfiles[options.refreshProfileId] = {
      ...legacyProfiles[options.refreshProfileId],
      access: options.refreshedAccess ?? "fake-refreshed-access-token",
      expires: Date.now() + 7_200_000,
    };
  }
  if (options.injectLegacyCliRows) {
    legacyProfiles[CLAUDE_CLI_PROFILE_ID] = {
      type: "oauth",
      provider: "anthropic",
      access: "fake-claude-cli-token",
      refresh: "fake-claude-cli-refresh",
      expires: Date.now() + 3_600_000,
    };
    legacyProfiles[CODEX_CLI_PROFILE_ID] = {
      type: "oauth",
      provider: "openai-codex",
      access: "fake-codex-cli-token",
      refresh: "fake-codex-cli-refresh",
      expires: Date.now() + 3_600_000,
    };
  }
  if (options.resurrectProfile) {
    legacyProfiles[options.resurrectProfile.id] = {
      type: "oauth",
      provider: "openai-codex",
      access: "fake-resurrected-access",
      refresh: "fake-resurrected-refresh",
      expires: Date.now() + 3_600_000,
      email: options.resurrectProfile.email,
      ...(options.resurrectProfile.accountId ? { accountId: options.resurrectProfile.accountId } : {}),
    };
  }
  const fixedPayload = {
    version: Number(raw.version ?? 1),
    profiles: legacyProfiles,
    ...(raw.order ? { order: raw.order } : {}),
    ...(raw.lastGood ? { lastGood: raw.lastGood } : {}),
    ...(raw.usageStats ? { usageStats: raw.usageStats } : {}),
  };
  fs.writeFileSync(authPath, `${JSON.stringify(fixedPayload, null, 2)}\n`, "utf8");
}

function makeFullSyntheticStore(now: number): AuthProfileStore {
  const machineMain: MachineSignInCredential = {
    type: "machine",
    provider: "google-antigravity",
    nodeId: "node-pc-01",
    email: "coder@example.com",
    status: "signed-in",
    statusAt: now - 5_000,
    metadata: { hostName: "workstation-1" },
  };
  const machineHome: MachineSignInCredential = {
    type: "machine",
    provider: "google-antigravity",
    nodeId: "node-pc-01",
    home: "d2",
    email: "coder-d2@example.com",
    status: "signed-in",
    statusAt: now - 4_000,
    metadata: { hostName: "workstation-1" },
  };

  return {
    version: 1,
    profiles: {
      "openai:api-key": {
        type: "api_key",
        provider: "openai",
        key: "fake-openai-key-value-never-in-sidecar",
      },
      "anthropic:work": {
        type: "oauth",
        provider: "anthropic",
        access: "fake-initial-access-secret",
        refresh: "fake-initial-refresh-secret",
        expires: now + 3_600_000,
        email: "work@example.com",
      },
      "google:default": {
        type: "api_key",
        provider: "google",
        key: "fake-google-key-secret",
      },
      "google-antigravity:node-pc-01": machineMain,
      "google-antigravity:node-pc-01~d2": machineHome,
    },
    operatorDisabled: {
      "google:default": { setAt: now - 10_000, note: "operator paused" },
    },
    accountPlace: {
      "openai:api-key": "not_routable",
    },
    accountKindPlaces: {
      "openai:api-key": { places: { "image-generation": "not_routable" } },
    },
    accountYes: {
      "anthropic:work": {
        chat: { by: "operator", at: now - 20_000, via: "page", phrase: "included" },
      },
    },
    accountYesSince: now - 30_000,
    agentUse: {
      "google-antigravity:node-pc-01": { allowed: true, by: "operator", at: new Date(now - 15_000).toISOString() },
      "google-antigravity:node-pc-01~d2": { allowed: true, by: "operator", at: new Date(now - 14_000).toISOString() },
    },
    arcUse: {
      "anthropic:work": { allowed: true, by: "operator", at: new Date(now - 12_000).toISOString() },
    },
    unattendedUse: {
      "openai:api-key": { allowed: false, by: "operator", at: new Date(now - 11_000).toISOString() },
    },
    othersUse: {
      "openai:api-key": { allowed: false, by: "upgrade", at: new Date(now - 11_000).toISOString() },
    },
    accountUseSince: now - 25_000,
    ownerBilling: {
      "openai:api-key": { default: { mode: "pay_per_use", by: "operator", at: new Date(now - 9_000).toISOString() } },
    },
    externalCliRemoved: {
      "openai-codex:default": {
        email: "removed@example.com",
        accountId: "acct-removed-1",
        removedAt: now - 50_000,
      },
    },
  };
}

let previousSingleStore: string | undefined;

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  recheckAuthSingleStoreEnabled();
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  resetStoreHealEventsForTests();
  resetAgentStoreUpgradesForTests();
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  recheckAuthSingleStoreEnabled();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("auth-profiles sidecar and store heal", () => {
  it("writes arcFormat and a mode-600 secret-free sidecar from both saveAuthProfileStore and upsertAuthProfileWithLock", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-write-");
    const now = 1_766_000_000_000;
    const store = makeFullSyntheticStore(now);
    saveAuthProfileStore(store, agentDir);

    const diskStore = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    expect(diskStore.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);

    const sidecarPath = resolveAuthStoreSidecarPath(authPath);
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const sidecarText = fs.readFileSync(sidecarPath, "utf8");

    // No secret field or credential material ever reaches the sidecar.
    expect(sidecarText).not.toContain("fake-openai-key-value-never-in-sidecar");
    expect(sidecarText).not.toContain("fake-initial-access-secret");
    expect(sidecarText).not.toContain("fake-initial-refresh-secret");
    expect(sidecarText).not.toContain("fake-google-key-secret");
    const sidecar = JSON.parse(sidecarText) as Record<string, unknown>;
    expect(sidecar.version).toBe(1);
    expect(Object.keys((sidecar.machineProfiles as Record<string, unknown>) ?? {}).toSorted()).toEqual([
      "google-antigravity:node-pc-01",
      "google-antigravity:node-pc-01~d2",
    ]);

    if (process.platform !== "win32") {
      expect(fs.statSync(sidecarPath).mode & 0o777).toBe(0o600);
    }

    // Upserting through upsertAuthProfileWithLock keeps arcFormat and refreshes sidecar without triggering a heal.
    const upserted = await upsertAuthProfileWithLock({
      agentDir,
      profileId: "mistral:key",
      credential: { type: "api_key", provider: "mistral", key: "fake-mistral-secret" },
    });
    expect(upserted?.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    const afterUpsertRaw = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    expect(afterUpsertRaw.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    expect(fs.readFileSync(sidecarPath, "utf8")).not.toContain("fake-mistral-secret");

    const bootOutcome = await healAuthProfileStoreAtPath({ agentDir, now: now + 1_000 });
    expect(bootOutcome).toEqual({ status: "clean" });
    expect(getRecordedStoreHealEventsThisBoot()).toEqual([]);
  });

  it("heals a store rewritten by a fixed-payload legacy writer: restores all sections & machine sign-ins, keeps refreshed tokens, drops injected old-CLI & tombstoned rows", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-heal-");
    const now = 1_766_000_000_000;
    const original = makeFullSyntheticStore(now);
    saveAuthProfileStore(original, agentDir);

    // Legacy CLI strips the store, refreshes anthropic:work, injects claude-cli/codex-cli, and resurrects tombstoned openai-codex:default.
    runLegacyFixedPayloadWriter(authPath, {
      refreshProfileId: "anthropic:work",
      refreshedAccess: "fake-refreshed-by-legacy-cli",
      injectLegacyCliRows: true,
      resurrectProfile: {
        id: "openai-codex:default",
        email: "removed@example.com",
        accountId: "acct-removed-1",
      },
    });

    // Verify the legacy writer truly stripped everything.
    const strippedRaw = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    expect(strippedRaw.arcFormat).toBeUndefined();
    expect(strippedRaw.agentUse).toBeUndefined();
    expect(strippedRaw.accountYesSince).toBeUndefined();
    expect(strippedRaw.accountUseSince).toBeUndefined();
    expect((strippedRaw.profiles as Record<string, unknown>)["google-antigravity:node-pc-01"]).toBeUndefined();

    // Read-only load heals in memory without writing to disk.
    const readOnlyStore = loadAuthProfileStoreForAgent(agentDir, {
      readOnly: true,
      mode: "canonical-no-external-sync",
    });
    expect(readOnlyStore.profiles["google-antigravity:node-pc-01"]).toBeDefined();
    expect(readOnlyStore.agentUse?.["google-antigravity:node-pc-01"]?.allowed).toBe(true);
    expect(JSON.parse(fs.readFileSync(authPath, "utf8")).arcFormat).toBeUndefined();

    // Boot heal restores and persists under the lock.
    const outcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: now + 60_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(outcome).toEqual({ status: "healed_from_sidecar" });

    const healed = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(healed.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    // Both machine sign-ins (including ~d2 home) are back.
    expect(healed.profiles["google-antigravity:node-pc-01"]).toEqual(
      original.profiles["google-antigravity:node-pc-01"],
    );
    expect(healed.profiles["google-antigravity:node-pc-01~d2"]).toEqual(
      original.profiles["google-antigravity:node-pc-01~d2"],
    );
    // Refreshed OAuth token is preserved.
    expect((healed.profiles["anthropic:work"] as { access?: string }).access).toBe("fake-refreshed-by-legacy-cli");
    // Injected old-CLI rows and tombstoned resurrection are dropped.
    expect(healed.profiles[CLAUDE_CLI_PROFILE_ID]).toBeUndefined();
    expect(healed.profiles[CODEX_CLI_PROFILE_ID]).toBeUndefined();
    expect(healed.profiles["openai-codex:default"]).toBeUndefined();
    // Every Arc section and original upgrade timestamps are back.
    expect(healed.operatorDisabled).toEqual(original.operatorDisabled);
    expect(healed.accountPlace).toEqual(original.accountPlace);
    expect(healed.accountKindPlaces).toEqual(original.accountKindPlaces);
    expect(healed.accountYes).toEqual(original.accountYes);
    expect(healed.accountYesSince).toBe(original.accountYesSince);
    expect(healed.agentUse).toEqual(original.agentUse);
    expect(healed.arcUse).toEqual(original.arcUse);
    expect(healed.unattendedUse).toEqual(original.unattendedUse);
    expect(healed.othersUse).toEqual(original.othersUse);
    expect(healed.accountUseSince).toBe(original.accountUseSince);
    expect(healed.ownerBilling).toEqual(original.ownerBilling);
    expect(healed.externalCliRemoved).toEqual(original.externalCliRemoved);

    // One heal event recorded with exact counts and pre-heal file mtime as rewrittenAt.
    const events = getRecordedStoreHealEventsThisBoot();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "restored",
      rewrittenAt: expect.any(Number),
      restored: {
        machineSignIns: 2,
        agentUse: true,
        accountUse: true,
        placesAndYeses: true,
        operatorDisabled: true,
        externalCliRemoved: true,
        ownerBilling: true,
        droppedOldCliCount: 2,
        droppedTombstonedCount: 1,
      },
    });

    // Running yes/use upgrades after boot heal records nothing and logs no account-yes-recorded.
    const logs: string[] = [];
    const yesRes = await recordYesForAutomaticUses({
      agentDir,
      now: now + 61_000,
      hasPlacesMigrationMarker: () => true,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
    const useRes = await recordAccountUsesAtUpgrade({
      agentDir,
      now: now + 61_000,
      hasPlacesMigrationMarker: () => true,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
    expect(yesRes).toBeUndefined();
    expect(useRes).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it("never resurrects a section Arc intentionally cleared and never overwrites values the store already holds", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-cleared-");
    const now = 1_766_000_000_000;
    const original = makeFullSyntheticStore(now);
    saveAuthProfileStore(original, agentDir);

    // Arc intentionally clears operatorDisabled and agentUse under the lock.
    await updateAuthProfileStoreWithLock({
      agentDir,
      loadMode: "canonical-no-external-sync",
      updater: (store) => {
        store.operatorDisabled = undefined;
        store.agentUse = undefined;
        return true;
      },
    });

    // Strip after Arc's clear: cleared sections stay cleared!
    runLegacyFixedPayloadWriter(authPath);
    // Also simulate a store that kept one explicit accountPlace entry (must never be overwritten).
    const stripped = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    stripped.accountPlace = { "openai:api-key": "routable" };
    fs.writeFileSync(authPath, `${JSON.stringify(stripped, null, 2)}\n`, "utf8");

    await healAuthProfileStoreAtPath({ agentDir, now: now + 5_000 });
    const healed = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(healed.operatorDisabled).toBeUndefined();
    expect(healed.agentUse).toBeUndefined();
    // Existing value in store was NOT overwritten by sidecar's "not_routable".
    expect(healed.accountPlace?.["openai:api-key"]).toBe("routable");
  });

  it("keeps pre-existing legacy CLI IDs and provably different accounts on tombstoned slots", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-keep-existing-");
    const now = 1_766_000_000_000;
    const store = makeFullSyntheticStore(now);
    store.profiles[CLAUDE_CLI_PROFILE_ID] = {
      type: "oauth",
      provider: "anthropic",
      access: "fake-preexisting-claude-cli",
      refresh: "fake-preexisting-refresh",
      expires: now + 3_600_000,
    };
    saveAuthProfileStore(store, agentDir);

    runLegacyFixedPayloadWriter(authPath, {
      injectLegacyCliRows: false,
      resurrectProfile: {
        id: "openai-codex:default",
        email: "different-person@example.com",
        accountId: "acct-different-99",
      },
    });

    await healAuthProfileStoreAtPath({ agentDir, now: now + 5_000 });
    const healed = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    // Pre-existing claude-cli stays; different-account openai-codex:default stays.
    expect(healed.profiles[CLAUDE_CLI_PROFILE_ID]).toBeDefined();
    expect(healed.profiles["openai-codex:default"]).toBeDefined();
  });

  it("drops only OAuth rows on tombstoned slots: an API key or token there stays", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-keep-non-oauth-");
    const now = 1_766_000_000_000;
    const store = makeFullSyntheticStore(now);
    store.externalCliRemoved = {
      ...store.externalCliRemoved,
      "openai:tombstoned-key": { removedAt: now - 1_000 },
      "anthropic:tombstoned-token": { removedAt: now - 1_000 },
    };
    saveAuthProfileStore(store, agentDir);

    runLegacyFixedPayloadWriter(authPath, { injectLegacyCliRows: false });
    const stripped = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, Record<string, unknown>>;
    stripped.profiles["openai:tombstoned-key"] = { type: "api_key", provider: "openai", key: "fake-key" };
    stripped.profiles["anthropic:tombstoned-token"] = { type: "token", provider: "anthropic", token: "fake-token" };
    fs.writeFileSync(authPath, `${JSON.stringify(stripped, null, 2)}\n`, "utf8");

    await healAuthProfileStoreAtPath({ agentDir, now: now + 5_000 });
    const healed = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(healed.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    expect(healed.profiles["openai:tombstoned-key"]).toEqual({ type: "api_key", provider: "openai", key: "fake-key" });
    expect(healed.profiles["anthropic:tombstoned-token"]).toEqual({
      type: "token",
      provider: "anthropic",
      token: "fake-token",
    });
  });

  it("guards both account-yes-upgrade and account-use-upgrade directly on a stripped store without a sidecar", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-no-sidecar-unrestarted-");
    const now = 1_766_000_000_000;

    // Stripped store written before this fix shipped: no arcFormat, no sidecar, no places, has API key.
    const strippedStore = {
      version: 1,
      profiles: {
        "openai:api-key": { type: "api_key", provider: "openai", key: "fake-openai-key" },
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "fake-access",
          refresh: "fake-refresh",
          expires: now + 3_600_000,
        },
      },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(strippedStore, null, 2)}\n`, "utf8");

    // Direct defense-in-depth guards refuse to stamp when called before boot heal settles the store.
    const warnings: string[] = [];
    const yesRes = await recordYesForAutomaticUses({
      agentDir,
      now: now + 1_000,
      hasPlacesMigrationMarker: () => true,
      log: { info: (m) => warnings.push(m), warn: (m) => warnings.push(m) },
    });
    const useRes = await recordAccountUsesAtUpgrade({
      agentDir,
      now: now + 1_000,
      hasPlacesMigrationMarker: () => true,
      log: { info: (m) => warnings.push(m), warn: (m) => warnings.push(m) },
    });
    expect(yesRes).toBeUndefined();
    expect(useRes).toBeUndefined();
    expect(warnings).toContain("evt=account-yes-recorded-skipped reason=store_stripped");
    expect(warnings).toContain("evt=account-use-recorded-skipped reason=store_stripped");

    const onDisk = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(onDisk.accountYesSince).toBeUndefined();
    expect(onDisk.accountYes).toBeUndefined();
    expect(onDisk.accountUseSince).toBeUndefined();

    // Lazy per-agent upgrade also skips on a stripped store.
    let persisted = false;
    upgradeAgentStoreOnFirstRead(
      { agentDir, store: structuredClone(onDisk) },
      {
        hasPlacesMigrationMarker: () => true,
        persist: async () => {
          persisted = true;
        },
      },
    );
    expect(persisted).toBe(false);
  });

  it("reverts ONLY chat-billing upgrade stamps dated accountYesSince on a stripped+restarted store without sidecar", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-no-sidecar-restarted-");
    const stampAt = 1_765_000_000_000;
    const olderAt = stampAt - 86_400_000;

    const restartedStripped: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:api-key": { type: "api_key", provider: "openai", key: "fake-openai-key" },
        "anthropic:api-key": { type: "api_key", provider: "anthropic", key: "fake-anthropic-key" },
        "google:api-key": { type: "api_key", provider: "google", key: "fake-google-key" },
        "openai-codex:sub": {
          type: "oauth",
          provider: "openai-codex",
          access: "fake-sub-access",
          refresh: "fake-sub-refresh",
          expires: stampAt + 3_600_000,
        },
      },
      accountYesSince: stampAt,
      accountYes: {
        "openai:api-key": {
          // Chat billing stamp from the bad restart -> MUST be dropped.
          chat: { by: "upgrade", at: stampAt, via: "upgrade", phrase: "pay_per_use" },
          // Non-chat kind -> MUST be kept.
          "image-generation": { by: "upgrade", at: stampAt, via: "upgrade", phrase: "pay_per_use" },
        },
        "anthropic:api-key": {
          // Operator yes -> MUST be kept.
          chat: { by: "operator", at: stampAt, via: "page", phrase: "pay_per_use" },
        },
        "google:api-key": {
          // Different timestamp (older yes) -> MUST be kept.
          chat: { by: "upgrade", at: olderAt, via: "upgrade", phrase: "pay_per_use" },
        },
        "openai-codex:sub": {
          // Non-billing subscription -> MUST be kept.
          chat: { by: "upgrade", at: stampAt, via: "upgrade", phrase: "included" },
        },
      },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(restartedStripped, null, 2)}\n`, "utf8");

    const outcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: stampAt + 10_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(outcome).toEqual({ status: "stripped_no_sidecar", droppedChatBillingStamps: 1 });

    const after = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(after.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    expect(after.accountYes?.["openai:api-key"]?.chat).toBeUndefined();
    expect(after.accountYes?.["openai:api-key"]?.["image-generation"]).toBeDefined();
    expect(after.accountYes?.["anthropic:api-key"]?.chat?.by).toBe("operator");
    expect(after.accountYes?.["google:api-key"]?.chat?.at).toBe(olderAt);
    expect(after.accountYes?.["openai-codex:sub"]?.chat).toBeDefined();

    // Second boot is clean (now carries arcFormat + sidecar).
    expect(
      await healAuthProfileStoreAtPath({
        agentDir,
        now: stampAt + 20_000,
        hasPlacesMigrationMarker: () => true,
      }),
    ).toEqual({ status: "clean" });
  });

  it("does not treat an OAuth-only install or a clean store with places as stripped", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-oauth-only-");
    const now = 1_766_000_000_000;

    // OAuth-only store (zero API keys): legitimately has no accountKindPlaces even after places migration.
    const oauthOnly: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "fake-access",
          refresh: "fake-refresh",
          expires: now + 3_600_000,
        },
      },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(oauthOnly, null, 2)}\n`, "utf8");
    expect(isStrippedStoreWithoutSidecar(oauthOnly, { hasSidecar: false, hasPlacesMigrationMarker: true })).toBe(false);

    const outcome = await healAuthProfileStoreAtPath({
      agentDir,
      now,
      hasPlacesMigrationMarker: () => true,
    });
    expect(outcome).toEqual({ status: "clean" });
    expect(undoStrippedChatBillingStampsInStore(oauthOnly)).toBe(0);

    // Clean pre-arcFormat store with API key AND stored places: not stripped.
    const cleanWithPlaces: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:api-key": { type: "api_key", provider: "openai", key: "fake-key" },
      },
      accountPlace: { "openai:api-key": "not_routable" },
    };
    expect(isStrippedStoreWithoutSidecar(cleanWithPlaces, { hasSidecar: false, hasPlacesMigrationMarker: true })).toBe(
      false,
    );
  });

  it("removes a stale target sidecar when boot-restore replaces auth-profiles.json with an older backup", async () => {
    const { root, agentDir, authPath } = makeTempAgentDir("p1-restore-sidecar-");
    const now = 1_766_000_000_000;

    // Target currently has its own store + sidecar with a machine sign-in and agentUse.
    saveAuthProfileStore(makeFullSyntheticStore(now), agentDir);
    const sidecarPath = resolveAuthStoreSidecarPath(authPath);
    expect(fs.existsSync(sidecarPath)).toBe(true);

    // Stage an older pre-arcFormat backup from another instance (different accounts, clean places, no machine sign-in).
    const stagedDir = path.join(root, ".restore", "imp-1", "files", "home", "agents", "default", "agent");
    fs.mkdirSync(stagedDir, { recursive: true });
    const stagedAuth = path.join(stagedDir, AUTH_PROFILE_FILENAME);
    const olderBackup: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:restored-key": { type: "api_key", provider: "openai", key: "fake-restored-key" },
      },
      accountPlace: { "openai:restored-key": "not_routable" },
      accountYesSince: now - 100_000,
    };
    fs.writeFileSync(stagedAuth, `${JSON.stringify(olderBackup, null, 2)}\n`, "utf8");

    // boot-restore moves auth-profiles.json into place and drops stale auth-profiles.arc.json.
    moveIntoPlace(root, stagedAuth, authPath, false, [sidecarPath]);
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // Next boot heal sees a clean restored store and NEVER grafts the target's old machine sign-ins or switches.
    const outcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: now + 5_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(outcome).toEqual({ status: "clean" });
    const after = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(after.profiles["google-antigravity:node-pc-01"]).toBeUndefined();
    expect(after.agentUse).toBeUndefined();
    expect(after.profiles["openai:restored-key"]).toBeDefined();
  });

  it("settles stripped no-sidecar store at boot heal so an unrelated save before boot steps never re-approves paid chat or unattended use", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-no-sidecar-intervening-save-");
    const now = 1_766_000_000_000;

    // Stripped store with no sidecar and no prior restart: pay-per-use OpenAI key + Nvidia key (billing + unattended default off).
    const strippedStore = {
      version: 1,
      profiles: {
        "openai:api-key": { type: "api_key", provider: "openai", key: "fake-openai-key" },
        "nvidia:default": { type: "api_key", provider: "nvidia", key: "fake-nvidia-key" },
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "fake-access",
          refresh: "fake-refresh",
          expires: now + 3_600_000,
        },
      },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(strippedStore, null, 2)}\n`, "utf8");

    // 1. Boot heal runs first.
    const bootOutcome = await healAuthProfileStoreAtPath({
      agentDir,
      now,
      hasPlacesMigrationMarker: () => true,
    });
    expect(bootOutcome).toEqual({ status: "stripped_no_sidecar", droppedChatBillingStamps: 0 });

    // 2. An unrelated locked save runs between boot heal and the boot upgrade steps (e.g. usageStats update).
    await updateAuthProfileStoreWithLock({
      agentDir,
      loadMode: "canonical-no-external-sync",
      updater: (store) => {
        store.usageStats = { "anthropic:work": { lastUsed: now + 500 } };
        return true;
      },
    });

    // 3. Boot upgrade steps run after the unrelated save.
    await recordYesForAutomaticUses({
      agentDir,
      now: now + 1_000,
      hasPlacesMigrationMarker: () => true,
    });
    await recordAccountUsesAtUpgrade({
      agentDir,
      now: now + 1_000,
      hasPlacesMigrationMarker: () => true,
    });

    const after = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    // Yeses are kept from boot heal on, and chat on paying accounts waits for the operator.
    expect(after.accountYesSince).toBe(now);
    expect(after.accountYes?.["openai:api-key"]?.chat).toBeUndefined();
    expect(after.accountYes?.["nvidia:default"]?.chat).toBeUndefined();
    expect(readAccountPlace(after, "openai:api-key", "chat")).toBe("not_routable");
    expect(readAccountPlace(after, "nvidia:default", "chat")).toBe("not_routable");
    // Non-chat kinds keep working under the 7 Dec ruling.
    expect(after.accountYes?.["openai:api-key"]?.["image-generation"]?.by).toBe("upgrade");
    // Account-use decision is also settled: billing accounts stay off for others and never gain unattended: true.
    expect(after.accountUseSince).toBe(now);
    expect(after.othersUse?.["openai:api-key"]?.allowed).toBe(false);
    expect(after.othersUse?.["nvidia:default"]?.allowed).toBe(false);
    expect(after.unattendedUse?.["nvidia:default"]).toBeUndefined();
  });

  it("removes a stale sidecar when writing the updated sidecar fails (sync and async)", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-sidecar-write-fail-");
    const now = 1_766_000_000_000;
    const store = makeFullSyntheticStore(now);
    saveAuthProfileStore(store, agentDir);

    const sidecarPath = resolveAuthStoreSidecarPath(authPath);
    expect(fs.existsSync(sidecarPath)).toBe(true);

    // A save whose sidecar sections changed (an unchanged sidecar is not rewritten at all).
    const changed: AuthProfileStore = { ...store, accountUseSince: now + 500 };

    // Sync write failure removes stale sidecar.
    writeAuthStoreWithSidecarSync(authPath, changed, now + 1_000, () => {
      throw new Error("simulated ENOSPC");
    });
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // Recreate sidecar, then verify async write failure also removes stale sidecar.
    saveAuthProfileStore(store, agentDir);
    expect(fs.existsSync(sidecarPath)).toBe(true);
    await writeAuthStoreWithSidecarAsync(authPath, changed, now + 2_000, async () => {
      throw new Error("simulated EACCES");
    });
    expect(fs.existsSync(sidecarPath)).toBe(false);
  });

  it("does not restore old settings or machine sign-ins onto a deleted or empty reset store when a stale sidecar stays", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-empty-store-reset-");
    const now = 1_766_000_000_000;
    saveAuthProfileStore(makeFullSyntheticStore(now), agentDir);

    const sidecarPath = resolveAuthStoreSidecarPath(authPath);
    expect(fs.existsSync(sidecarPath)).toBe(true);

    // Case 1: store file reset to empty `{ version: 1, profiles: {} }` without arcFormat while stale sidecar remains.
    fs.writeFileSync(authPath, `${JSON.stringify({ version: 1, profiles: {} }, null, 2)}\n`, "utf8");
    const loadedEmpty = loadAuthProfileStoreForAgent(agentDir, { readOnly: true, mode: "canonical-no-external-sync" });
    expect(loadedEmpty.profiles).toEqual({});
    expect(loadedEmpty.agentUse).toBeUndefined();
    expect(loadedEmpty.accountYesSince).toBeUndefined();

    const bootEmptyOutcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: now + 5_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(bootEmptyOutcome).toEqual({ status: "clean" });
    const afterEmpty = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(afterEmpty.profiles).toEqual({});
    expect(afterEmpty.agentUse).toBeUndefined();

    // Case 2: store file deleted completely while stale sidecar remains.
    fs.rmSync(authPath, { force: true });
    const bootDeletedOutcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: now + 6_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(bootDeletedOutcome).toEqual({ status: "absent" });
    expect(fs.existsSync(authPath)).toBe(false);
    expect(getRecordedStoreHealEventsThisBoot()).toEqual([]);
  });

  it("also reverts unattended-billing upgrade stamps dated accountUseSince on a stripped+restarted store", async () => {
    const { agentDir, authPath } = makeTempAgentDir("p1-no-sidecar-restarted-unattended-");
    const stampAt = 1_765_000_000_000;
    const stampIso = new Date(stampAt).toISOString();

    const restartedStripped: AuthProfileStore = {
      version: 1,
      profiles: {
        "nvidia:default": { type: "api_key", provider: "nvidia", key: "fake-nvidia-key" },
        "openai:api-key": { type: "api_key", provider: "openai", key: "fake-openai-key" },
      },
      accountYesSince: stampAt,
      accountUseSince: stampAt,
      unattendedUse: {
        // Stamped by upgrade at accountUseSince on a billing account -> MUST be reverted.
        "nvidia:default": { allowed: true, by: "upgrade", at: stampIso },
        // Set by operator -> MUST be kept.
        "openai:api-key": { allowed: true, by: "operator", at: stampIso },
      },
    };
    fs.writeFileSync(authPath, `${JSON.stringify(restartedStripped, null, 2)}\n`, "utf8");

    const outcome = await healAuthProfileStoreAtPath({
      agentDir,
      now: stampAt + 10_000,
      hasPlacesMigrationMarker: () => true,
    });
    expect(outcome).toEqual({ status: "stripped_no_sidecar", droppedChatBillingStamps: 0 });

    const after = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(after.arcFormat).toBe(AUTH_STORE_ARC_FORMAT);
    expect(after.unattendedUse?.["nvidia:default"]).toBeUndefined();
    expect(after.unattendedUse?.["openai:api-key"]?.by).toBe("operator");
  });
});
