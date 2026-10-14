import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upsertAuthProfileWithLock } from "./profiles.js";
import {
  __testing as runtimeCredentialUpdateTesting,
  subscribeToAuthProfileCredentialUpdates,
} from "./runtime-credential-updates.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
  resolveAuthProfileStoreIdentity,
} from "./store.js";

describe("upsertAuthProfileWithLock", () => {
  let agentDir: string;
  let authPath: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-profile-upsert-"));
    authPath = path.join(agentDir, "auth-profiles.json");
  });

  afterEach(() => {
    runtimeCredentialUpdateTesting.reset();
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("updates active runs and clears frozen snapshots when an OAuth profile reconnects", async () => {
    const oldStore = {
      version: 1,
      profiles: {
        "anthropic:primary": {
          type: "oauth" as const,
          provider: "anthropic",
          access: "old-access",
          refresh: "old-refresh",
          expires: Date.now() + 60_000,
        },
      },
    };
    fs.writeFileSync(authPath, JSON.stringify(oldStore), "utf8");
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store: oldStore }]);

    const publishedAccess: string[] = [];
    const unsubscribe = subscribeToAuthProfileCredentialUpdates({
      storeIdentity: resolveAuthProfileStoreIdentity(agentDir),
      provider: "anthropic",
      profileIds: ["anthropic:primary"],
      onUpdate: (update) => publishedAccess.push(update.credential.access),
    });

    const updated = await upsertAuthProfileWithLock({
      profileId: "anthropic:primary",
      credential: {
        type: "oauth",
        provider: "anthropic",
        access: "fresh-access",
        refresh: "fresh-refresh",
        expires: Date.now() + 120_000,
      },
      agentDir,
    });
    unsubscribe();

    expect(updated?.profiles["anthropic:primary"]).toMatchObject({ access: "fresh-access" });
    expect(publishedAccess).toEqual(["fresh-access"]);
    expect(ensureAuthProfileStore(agentDir).profiles["anthropic:primary"]).toMatchObject({
      access: "fresh-access",
    });
  });

  it("clears stale failure state while preserving deliberate usage cooldowns", async () => {
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "openai:work": {
            type: "api_key",
            provider: "openai",
            keyRef: { source: "vault", provider: "player-one", id: "old-item" },
          },
        },
        usageStats: {
          "openai:work": {
            lastUsed: 55,
            errorCount: 4,
            cooldownUntil: 456,
            disabledUntil: 789,
            disabledReason: "auth_permanent",
            failureCounts: { auth_permanent: 4 },
            lastFailureAt: 44,
            usageCooldownUntil: 999,
            usageCooldownReason: "meter",
          },
        },
        externalCliRemoved: { "openai:work": { removedAt: 10 } },
      }),
      "utf8",
    );

    const updated = await upsertAuthProfileWithLock({
      profileId: "openai:work",
      credential: {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "player-one", id: "new-item" },
      },
      agentDir,
    });

    expect(updated?.profiles["openai:work"]).toMatchObject({
      keyRef: { source: "vault", provider: "player-one", id: "new-item" },
    });
    expect(updated?.usageStats?.["openai:work"]).toEqual({
      lastUsed: 55,
      errorCount: 0,
      lastFailureAt: 44,
      usageCooldownUntil: 999,
      usageCooldownReason: "meter",
    });
    expect(updated?.externalCliRemoved?.["openai:work"]).toBeUndefined();
  });
});
