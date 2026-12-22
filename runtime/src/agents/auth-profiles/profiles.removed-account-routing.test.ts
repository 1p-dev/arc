/**
 * Removing an account cleans the routing entries that name it (Use in Arc, T-1206, plan section 05): after the
 * credential store's own write, outside its lock, for the account and the router accounts removed with it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanup = vi.hoisted(() => ({ calls: [] as string[][], fail: false }));
vi.mock("../routing/removed-account-entries.js", () => ({
  cleanRoutingAfterAccountsRemoved: async (ids: readonly string[]) => {
    cleanup.calls.push([...ids]);
    if (cleanup.fail) {
      throw new Error("routing store unavailable");
    }
    return undefined;
  },
}));

const harnessCleanup = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("../routing/removed-account-harness-models.js", () => ({
  cleanHarnessModelsAfterAccountsRemoved: async (ids: readonly string[]) => {
    harnessCleanup.calls.push([...ids]);
    return [];
  },
}));

const harnessPools = vi.hoisted(() => ({ calls: [] as string[][], fail: false }));
vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  removeProfilesFromHarnessPoolValues: async (ids: readonly string[]) => {
    harnessPools.calls.push([...ids]);
    if (harnessPools.fail) {
      throw new Error("database is locked");
    }
    return 0;
  },
}));

const { deleteAuthProfile, deleteAuthProfilesForProvider } = await import("./profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots } = await import("./store.js");

describe("an account removal cleans routing of it", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-removed-routing-"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "vendor:work": { type: "api_key", provider: "vendor", key: "test-key-1" }, // secret-scan-ok
          "vendor:home": { type: "api_key", provider: "vendor", key: "test-key-2" }, // secret-scan-ok
          "other:default": { type: "api_key", provider: "other", key: "test-key-3" }, // secret-scan-ok
        },
      }),
    );
    cleanup.calls = [];
    cleanup.fail = false;
    harnessCleanup.calls = [];
    harnessPools.calls = [];
    harnessPools.fail = false;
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

  it("after one account is deleted", async () => {
    const result = await deleteAuthProfile({ profileId: "vendor:work", agentDir });
    expect(result.status).toBe("deleted");
    expect(cleanup.calls).toEqual([["vendor:work"]]);
    // Harness agents' model lists are cleaned in the same removal, also when the routing cleanup fails.
    expect(harnessCleanup.calls).toEqual([["vendor:work"]]);
    // And every harness's own list.
    expect(harnessPools.calls).toEqual([["vendor:work"]]);
  });

  it("after a provider's accounts are deleted", async () => {
    const result = await deleteAuthProfilesForProvider({ provider: "vendor", agentDir });
    expect(result.status).toBe("updated");
    expect(cleanup.calls.map((ids) => ids.toSorted())).toEqual([["vendor:home", "vendor:work"]]);
    expect(harnessPools.calls.map((ids) => ids.toSorted())).toEqual([["vendor:home", "vendor:work"]]);
  });

  it("a routing.db failure in the harness-list cleanup never fails the removal", async () => {
    harnessPools.fail = true;
    expect((await deleteAuthProfile({ profileId: "vendor:work", agentDir })).status).toBe("deleted");
    expect(harnessPools.calls).toEqual([["vendor:work"]]);
    expect((await deleteAuthProfilesForProvider({ provider: "other", agentDir })).status).toBe("updated");
    expect(harnessPools.calls).toEqual([["vendor:work"], ["other:default"]]);
  });

  it("not when nothing was removed, and a failed cleanup never fails the removal", async () => {
    expect((await deleteAuthProfile({ profileId: "nobody:x", agentDir })).status).toBe("not_found");
    expect(cleanup.calls).toEqual([]);
    cleanup.fail = true;
    expect((await deleteAuthProfile({ profileId: "other:default", agentDir })).status).toBe("deleted");
  });
});
