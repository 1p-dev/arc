import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAccountAvailability } from "../../canon/availability.js";
import { clearOperatorDisable, readOperatorDisable, setOperatorDisable } from "./operator-disable.js";
import { refreshOAuthProfileWithLock, upsertAuthProfileWithLock } from "./profiles.js";
import { selectAuthProfile } from "./select.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "./store.js";
import { isProfileInCooldown, markAuthProfileUsed } from "./usage.js";

const PROFILE_ID = "anthropic:work";

describe("operator disable (rulings 19/21)", () => {
  let agentDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-disable-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE_ID]: { type: "api_key", provider: "anthropic", key: "k" },
        },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  function persistedStore(): { operatorDisabled?: Record<string, { until?: number }> } {
    return JSON.parse(fs.readFileSync(authPath, "utf8"));
  }

  it("persists a timed disable, makes the account unusable, and expires by derivation", async () => {
    const now = Date.now();
    expect(await setOperatorDisable({ profileId: PROFILE_ID, durationMs: 7_200_000, agentDir, now })).toBe(true);
    const onDisk = persistedStore();
    expect(onDisk.operatorDisabled?.[PROFILE_ID]?.until).toBe(now + 7_200_000);

    const store = ensureAuthProfileStore(agentDir);
    expect(isProfileInCooldown(store, PROFILE_ID, now + 1)).toBe(true);
    const verdict = resolveAccountAvailability({
      provider: "anthropic",
      operatorDisable: readOperatorDisable(store, PROFILE_ID),
      now: now + 1,
    });
    expect(verdict).toEqual({ state: "disabled", source: "operator", until: now + 7_200_000 });

    // Expiry is read-side derivation, never a sweep.
    expect(isProfileInCooldown(store, PROFILE_ID, now + 7_200_001)).toBe(false);
    expect(
      resolveAccountAvailability({
        provider: "anthropic",
        operatorDisable: readOperatorDisable(store, PROFILE_ID),
        now: now + 7_200_001,
      }).state,
    ).toBe("available");
  });

  it("treats a permanent disable as standing until cleared", async () => {
    const now = Date.now();
    await setOperatorDisable({ profileId: PROFILE_ID, agentDir, now });
    const store = ensureAuthProfileStore(agentDir);
    expect(isProfileInCooldown(store, PROFILE_ID, now + 365 * 24 * 60 * 60 * 1000)).toBe(true);

    expect(await clearOperatorDisable({ profileId: PROFILE_ID, agentDir })).toBe(true);
    expect(persistedStore().operatorDisabled).toBeUndefined();
  });

  it("refuses to disable an unknown account", async () => {
    expect(await setOperatorDisable({ profileId: "anthropic:nope", agentDir })).toBe(false);
    expect(persistedStore().operatorDisabled).toBeUndefined();
  });

  it("survives unrelated locked writes (sweep immunity of the store key)", async () => {
    const now = Date.now();
    await setOperatorDisable({ profileId: PROFILE_ID, agentDir, now });
    await markAuthProfileUsed({ store: ensureAuthProfileStore(agentDir), profileId: PROFILE_ID, agentDir });
    expect(persistedStore().operatorDisabled?.[PROFILE_ID]).toBeTruthy();
  });

  it("is never an automatic cooldown-probe target", async () => {
    const now = Date.now();
    const future = now + 60_000;
    const store = {
      version: 1,
      profiles: {
        "anthropic:a": { type: "api_key" as const, provider: "anthropic", key: "k" },
        "anthropic:b": { type: "api_key" as const, provider: "anthropic", key: "k" },
      },
      usageStats: {
        "anthropic:a": { cooldownUntil: future },
        "anthropic:b": { cooldownUntil: future },
      },
      operatorDisabled: { "anthropic:a": { setAt: now } },
    };
    // Both cooled; the pin is disabled — the probe must land on the sibling.
    const selection = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:a",
      allowCooldownProbe: true,
      now,
    });
    expect(selection.allInCooldown).toBe(true);
    expect(selection.profileId).toBe("anthropic:b");

    // Everything cooled AND disabled — no probe target at all.
    const exhausted = selectAuthProfile({
      store: {
        ...store,
        operatorDisabled: {
          "anthropic:a": { setAt: now },
          "anthropic:b": { setAt: now },
        },
      },
      provider: "anthropic",
      allowCooldownProbe: true,
      now,
    });
    expect(exhausted.profileId).toBeUndefined();
    expect(exhausted.isProbe).toBe(false);
  });

  it("stays visible through a frozen runtime snapshot, set and clear alike ({025}'s find)", async () => {
    const now = Date.now();
    // Snapshot activated BEFORE any disable exists.
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store: ensureAuthProfileStore(agentDir) }]);

    await setOperatorDisable({ profileId: PROFILE_ID, agentDir, now });
    const afterSet = ensureAuthProfileStore(agentDir);
    expect(isProfileInCooldown(afterSet, PROFILE_ID, now + 1)).toBe(true);

    await clearOperatorDisable({ profileId: PROFILE_ID, agentDir });
    const afterClear = ensureAuthProfileStore(agentDir);
    expect(isProfileInCooldown(afterClear, PROFILE_ID, now + 1)).toBe(false);
  });

  it("never blocks background token maintenance, and maintenance never lifts it", async () => {
    // Canonical ruling: an operator disable stops SERVING, never MAINTENANCE —
    // background refresh keeps a disabled account healthy so it is not stale
    // when re-enabled, and only a DELIBERATE reconnect lifts the disable.
    const now = Date.now();
    const oauthProfileId = "anthropic:oauth";
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE_ID]: { type: "api_key", provider: "anthropic", key: "k" },
          [oauthProfileId]: {
            type: "oauth",
            provider: "anthropic",
            access: "stale-access",
            refresh: "stale-refresh",
            expires: now - 1000,
          },
        },
      }),
      "utf8",
    );
    await setOperatorDisable({ profileId: oauthProfileId, agentDir, now });

    const freshExpiry = now + 3_600_000;
    const result = await refreshOAuthProfileWithLock({
      profileId: oauthProfileId,
      provider: "anthropic",
      agentDir,
      exchange: async (credential) => ({
        access: "fresh-access",
        refresh: credential.refresh,
        expires: freshExpiry,
      }),
    });
    expect(result.status).toBe("updated");

    const persisted = persistedStore() as {
      operatorDisabled?: Record<string, unknown>;
      profiles?: Record<string, { expires?: number }>;
    };
    // Maintenance ran: the credential is fresh.
    expect(persisted.profiles?.[oauthProfileId]?.expires).toBe(freshExpiry);
    // Maintenance never lifts the disable (only a deliberate reconnect does).
    expect(persisted.operatorDisabled?.[oauthProfileId]).toBeTruthy();
    // And the account stays unselectable for serving throughout.
    expect(isProfileInCooldown(ensureAuthProfileStore(agentDir), oauthProfileId, now + 1)).toBe(true);
  });

  it("is lifted by a deliberate reconnect of the same account (ruling 21)", async () => {
    await setOperatorDisable({ profileId: PROFILE_ID, agentDir });
    await upsertAuthProfileWithLock({
      profileId: PROFILE_ID,
      credential: { type: "api_key", provider: "anthropic", key: "fresh" },
      agentDir,
    });
    expect(persistedStore().operatorDisabled).toBeUndefined();
  });

  it("is preserved when preserveOperatorDisable is set while saving the updated credential", async () => {
    const now = Date.now();
    await setOperatorDisable({ profileId: PROFILE_ID, agentDir, now });
    await upsertAuthProfileWithLock({
      profileId: PROFILE_ID,
      credential: { type: "api_key", provider: "anthropic", key: "fresh-agent-key" },
      preserveOperatorDisable: true,
      agentDir,
    });
    const saved = persistedStore() as {
      operatorDisabled?: Record<string, { setAt: number }>;
      profiles?: Record<string, { key?: string }>;
    };
    expect(saved.profiles?.[PROFILE_ID]?.key).toBe("fresh-agent-key");
    expect(saved.operatorDisabled?.[PROFILE_ID]).toEqual({ setAt: now });
  });
});
