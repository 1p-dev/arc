import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAccountAddTarget, reconcilePoolMembership, writeAccountAddTarget } from "../routing/pool-membership.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import { readRemovedAccounts } from "../routing/removed-accounts.js";
import { readHarnessPoolValue, setRoutingDbPathForTests, writeHarnessPoolValue } from "../routing/store.js";
import { deleteAuthProfile, deleteAuthProfilesForProvider } from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

/**
 * D-1207 review P1-2: an account deleted outside `onboard.auth.remove` (a superseded dead origin retired by a reconnect,
 * a router tool) leaves every pool. A stale id left in Default would be taken by the next sign-in landing on the same id
 * (`chooseOAuthProfileId` only checks the store), which would then skip the pool it was added from.
 */

let stateDir = "";
let agentDir = "";
let previousStateDir: string | undefined;
let previousSingleStore: string | undefined;

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-delete-strips-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  agentDir = path.join(stateDir, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
        "openai:b": { type: "api_key", provider: "openai", key: "test-b" }, // secret-scan-ok -- inert test fixture
      },
    }),
    "utf8",
  );
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:default", "openai:b"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({ id: "g1", name: "G1", isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
  reconcilePoolMembership({ candidates: [{ id: "anthropic:default" }, { id: "openai:b" }] });
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(null);
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("deleteAuthProfile strips the account from every pool", () => {
  it("leaves no stale id, so a sign-in on the same id with G1 open lands in G1 only", async () => {
    expect(await deleteAuthProfile({ profileId: "anthropic:default", agentDir })).toMatchObject({ status: "deleted" });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["openai:b"]);

    // Frank signs in again with G1 open; the new row lands on the same id.
    writeAccountAddTarget("g1", Date.now(), "anthropic");
    reconcilePoolMembership({
      candidates: [
        { id: "anthropic:default", provider: "anthropic" },
        { id: "openai:b", provider: "openai" },
      ],
    });
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:default"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["openai:b"]);
    expect(readAccountAddTarget()).toBeUndefined();
  });
});

describe("deleteAuthProfile strips the account from every harness's own list", () => {
  it("drops it from bound lists' accounts and out, so a sign-in on the same id does not come back into them", async () => {
    writeHarnessPoolValue("kimi", {
      accounts: [{ profileId: "kimi:default" }],
      out: ["anthropic:default"],
      poolId: "kimi-code-pool",
    });
    writeHarnessPoolValue("opencode", {
      accounts: [{ profileId: "anthropic:default" }, { profileId: "openai:b" }],
      poolId: "default",
    });
    // No pool bound: left as stored.
    writeHarnessPoolValue("pi", { accounts: [{ profileId: "anthropic:default" }] });
    writeHarnessPoolValue("codex", { accounts: [{ profileId: "openai:b" }], out: ["openai:c"], poolId: "codex-pool" });

    expect(await deleteAuthProfile({ profileId: "anthropic:default", agentDir })).toMatchObject({ status: "deleted" });

    expect(readHarnessPoolValue("kimi")).toEqual({
      accounts: [{ profileId: "kimi:default" }],
      poolId: "kimi-code-pool",
    });
    expect(readHarnessPoolValue("opencode")).toEqual({ accounts: [{ profileId: "openai:b" }], poolId: "default" });
    expect(readHarnessPoolValue("pi")).toEqual({ accounts: [{ profileId: "anthropic:default" }] });
    expect(readHarnessPoolValue("codex")).toEqual({
      accounts: [{ profileId: "openai:b" }],
      out: ["openai:c"],
      poolId: "codex-pool",
    });
  });
});

describe("a real delete records the removal the run-time reads", () => {
  it("records an operator removal, a provider disconnect and a reconnect retirement, each with its cause", async () => {
    expect(readRemovedAccounts().size).toBe(0);
    await deleteAuthProfile({ profileId: "anthropic:default", agentDir });
    expect(readRemovedAccounts().get("anthropic:default")).toMatchObject({ cause: "operator" });

    await deleteAuthProfilesForProvider({ provider: "openai", agentDir });
    expect(readRemovedAccounts().get("openai:b")).toMatchObject({ cause: "provider-disconnect" });
  });

  it("records the cause the caller names", async () => {
    await deleteAuthProfile({ profileId: "anthropic:default", agentDir, removedBy: "reconnect-retired" });
    expect(readRemovedAccounts().get("anthropic:default")).toMatchObject({ cause: "reconnect-retired" });
  });

  it("records nothing for an account the same call just created (a connect rolled back)", async () => {
    await deleteAuthProfile({ profileId: "anthropic:default", agentDir, removedBy: false });
    expect(readRemovedAccounts().has("anthropic:default")).toBe(false);
  });

  it("records nothing when nothing was deleted", async () => {
    expect(await deleteAuthProfile({ profileId: "anthropic:missing", agentDir })).toMatchObject({
      status: "not_found",
    });
    expect(readRemovedAccounts().size).toBe(0);
  });
});
