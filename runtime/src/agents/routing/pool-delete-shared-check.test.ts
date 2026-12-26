/**
 * `delete_pool` and `update_pool`, on real stores with no injected readers: asked through the
 * `routing` tool and approved through `applyPoolAssignRequest`, both on the reader `pools.delete` uses.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { createApiKey } from "../../gateway/api-keys-store.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../providers/store.js";
import { runRoutingPoolAction } from "../tools/routing-pools.js";
import { isPlatformFaultCode } from "../tools/tool-refusal.js";
import { applyPoolAssignRequest } from "./pool-assign-request.js";
import { resetRoutingDbDegradedWarnForTests } from "./pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  readAccountPoolWithRevision,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests, writeHarnessPoolValue } from "./store.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const SHARED = "anthropic:shared";
const EXPIRED = "anthropic:expired";
const ROUTER = "cliproxy:default";
const ROUTER_COPY = "anthropic:via-router";
const COULD_NOT_CHECK = "Arc couldn't check what uses Studio Pool, so it wasn't deleted. Try again in a moment.";

const PROFILES: Record<string, AuthProfileCredential> = {
  [SHARED]: { type: "api_key", provider: "anthropic", key: "sk-shared" }, // secret-scan-ok -- inert test fixture
  [EXPIRED]: {
    type: "token",
    provider: "anthropic",
    token: "tok-expired", // secret-scan-ok -- inert test fixture
    expires: 1_000,
  },
  [ROUTER]: { type: "api_key", provider: "cliproxy", key: "sk-router" }, // secret-scan-ok -- inert test fixture
  [ROUTER_COPY]: {
    type: "api_key",
    provider: "anthropic",
    accountKind: "subscription",
    servedModels: [],
    servedKinds: [],
    via: { adapter: "cliproxy", connectionProfileId: ROUTER, prefix: "a1", ref: "ref-1", label: "CLIProxyAPI" },
  } as AuthProfileCredential,
};

const SESSION = "agent:main:aa:chat-1";
const askAccess = vi.fn(async () => ({
  ok: true as const,
  requestId: "req-1",
  question: "Confirm",
  message: "Waiting for operator confirmation.",
  alreadyAsked: false,
}));

function askTool(
  action: "create_pool" | "delete_pool" | "update_pool",
  params: Record<string, unknown>,
  extra: { sandboxed?: boolean } = {},
) {
  return runRoutingPoolAction(action, params, {
    sessionKey: SESSION,
    operatorDeviceTurn: { sessionKey: SESSION, origin: { origin: "operator", passedOn: false } },
    askAccess,
    ...(extra.sandboxed === undefined ? {} : { sandboxed: extra.sandboxed }),
  });
}

function setPool(id: string, name: string, accountOrder: string[]): void {
  writeAccountPool({
    id,
    name,
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function card(targetKind: "pool-delete" | "pool-update", extra: Record<string, unknown> = {}) {
  return {
    kind: "pool-assign",
    poolId: "studio",
    poolName: "Studio Pool",
    payerSummary: "Studio Pool (studio)",
    targetKind,
    targetId: "studio",
    coversChildren: true,
    ...extra,
  } as unknown as PoolAssignRequestChange;
}

async function approvalError(change: PoolAssignRequestChange): Promise<Error> {
  try {
    await applyPoolAssignRequest(change);
  } catch (error) {
    return error as Error;
  }
  throw new Error("the approval went through");
}

describe("pool changes by an agent, on the server's own check", () => {
  let dir = "";
  const savedEnv = { state: process.env.PLAYER_ONE_STATE_DIR, agent: process.env.PLAYER_ONE_AGENT_DIR };

  function writeAuthStore(text = JSON.stringify({ version: 1, profiles: PROFILES })): void {
    writeFileSync(path.join(dir, "auth-profiles.json"), text, "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    askAccess.mockClear();
    dir = mkdtempSync(path.join(tmpdir(), "pool-shared-check-"));
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_AGENT_DIR = dir;
    resetRoutingDbDegradedWarnForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setSessionsDbPathForTests(path.join(dir, "sessions.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    writeAuthStore();
    setPool(DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, [SHARED]);
    setPool("studio", "Studio Pool", [SHARED]);
  });

  afterEach(() => {
    closeRoutingStore();
    closeSessionsDb();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setSessionsDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    for (const [key, value] of [
      ["PLAYER_ONE_STATE_DIR", savedEnv.state],
      ["PLAYER_ONE_AGENT_DIR", savedEnv.agent],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("deletes an unused pool: one card, then gone on approval, with Default Pool untouched", async () => {
    expect(await askTool("delete_pool", { poolId: "studio" })).toMatchObject({ status: "pending", poolId: "studio" });
    expect(askAccess).toHaveBeenCalledTimes(1);
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({ change: expect.objectContaining({ accountOrder: [SHARED] }) }),
    );
    await applyPoolAssignRequest(card("pool-delete", { accountOrder: [SHARED] }));
    expect(readAccountPool("studio")).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([SHARED]);
  });

  it("names the pool's harness sign-ins on a delete's card, and refuses the approval when one was swapped since", async () => {
    const withSignIn = (ref: string) =>
      writeAccountPool({
        id: "studio",
        name: "Studio Pool",
        isDefault: false,
        accountOrder: [SHARED],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [ref],
      });
    withSignIn("google-antigravity:node-1");
    await askTool("delete_pool", { poolId: "studio" });
    const change = expect.objectContaining({
      previousHarnessSignInRefs: ["google-antigravity:node-1"],
      removedHarnessSignInLabels: { "google-antigravity:node-1": expect.stringContaining("node-1") },
    });
    expect(askAccess).toHaveBeenCalledWith(expect.objectContaining({ change }));

    const asked = { accountOrder: [SHARED], previousHarnessSignInRefs: ["google-antigravity:node-1"] };
    withSignIn("google-antigravity:node-2");
    expect(await approvalError(card("pool-delete", asked))).toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    withSignIn("google-antigravity:node-1");
    await applyPoolAssignRequest(card("pool-delete", asked));
    expect(readAccountPool("studio")).toBeUndefined();
  });

  it("deletes a pool whose harness sign-in list was emptied, and refuses when it was emptied after the card", async () => {
    const withSignIns = (harnessSignInRefs: string[]) =>
      writeAccountPool({
        id: "studio",
        name: "Studio Pool",
        isDefault: false,
        accountOrder: [SHARED],
        strategy: { kind: "inherit" },
        harnessSignInRefs,
      });
    const neverListed = card("pool-delete", { accountOrder: [SHARED], previousHarnessSignInRefs: null });
    withSignIns([]);
    expect(await approvalError(neverListed)).toBeInstanceOf(PermissionRequestStaleError);
    await askTool("delete_pool", { poolId: "studio" });
    const change = expect.objectContaining({ previousHarnessSignInRefs: [] });
    expect(askAccess).toHaveBeenCalledWith(expect.objectContaining({ change }));
    await applyPoolAssignRequest(card("pool-delete", { accountOrder: [SHARED], previousHarnessSignInRefs: [] }));
    expect(readAccountPool("studio")).toBeUndefined();
  });

  it("refuses the approval when an account joined the pool after the card", async () => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, [SHARED, EXPIRED]);
    setPool("studio", "Studio Pool", [SHARED, EXPIRED]);
    const refused = await approvalError(card("pool-delete", { accountOrder: [SHARED] }));
    expect(refused).toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED, EXPIRED]);
  });

  it.each([
    ["projects", () => getPlayerOneDb().exec("ALTER TABLE projects RENAME TO projects_away")],
    ["agent pools", () => openRoutingStoreHandle()?.db.exec("ALTER TABLE agent_pools RENAME TO agent_pools_away")],
    [
      "sessions",
      () => {
        writeFileSync(path.join(dir, "bad-sessions.db"), "not a sqlite database");
        setSessionsDbPathForTests(path.join(dir, "bad-sessions.db"));
      },
    ],
    ["API keys", () => getPlayerOneDb().exec("ALTER TABLE api_keys RENAME TO api_keys_away")],
    [
      "accounts",
      () => {
        setPool("studio", "Studio Pool", [EXPIRED]);
        writeAuthStore("{ not json");
      },
    ],
  ])("refuses a delete when the %s store can't be read, asked and approved", async (_label, breakStore) => {
    breakStore();
    const asked = await askTool("delete_pool", { poolId: "studio" });
    expect(asked).toEqual({ status: "error", error: "pool_check_failed", message: COULD_NOT_CHECK });
    expect(isPlatformFaultCode("pool_check_failed")).toBe(true);
    expect(askAccess).not.toHaveBeenCalled();

    const refused = await approvalError(card("pool-delete"));
    expect(refused.message).toBe(COULD_NOT_CHECK);
    // Not stale: the same card can be answered again once the store reads.
    expect(refused).not.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
  });

  it.each([
    ["an account with an expired token", EXPIRED],
    ["a router's own connection", ROUTER],
  ])("refuses a delete while the pool alone holds %s", async (_label, profileId) => {
    setPool("studio", "Studio Pool", [SHARED, profileId]);
    const asked = await askTool("delete_pool", { poolId: "studio" });
    expect(asked).toMatchObject({ error: "pool_in_use", users: [{ kind: "account", id: profileId }] });
    expect(askAccess).not.toHaveBeenCalled();

    const refused = await approvalError(card("pool-delete"));
    expect(refused).toBeInstanceOf(PermissionRequestStaleError);
    expect(refused.message).toContain("is only in this pool: add it to another pool or disconnect it first.");
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED, profileId]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([SHARED]);
  });

  it("refuses a delete while a harness is bound to the pool, and names it", async () => {
    writeHarnessPoolValue("claude", { poolId: "studio", accounts: [] });
    const message = "Studio Pool is still used by Claude Code. Move them to another pool first.";
    expect(await askTool("delete_pool", { poolId: "studio" })).toMatchObject({
      error: "pool_in_use",
      message,
      users: [{ kind: "harness", id: "claude", name: "Claude Code" }],
    });
    expect((await approvalError(card("pool-delete"))).message).toBe(message);
    expect(readAccountPool("studio")).toBeDefined();
  });

  it.each([
    ["not JSON", "{ not json"],
    ["a pool id that isn't text", '{"poolId":7,"accounts":[]}'],
  ])("refuses a delete while a harness's stored setting is %s, and names the harness", async (_label, stored) => {
    writeHarnessPoolValue("claude", { accounts: [] });
    openRoutingStoreHandle()
      ?.db.prepare("UPDATE routing_settings SET value_json = ? WHERE key = 'harnessPool:claude'")
      .run(stored);
    const message = "Arc couldn't read Claude Code's saved account pool setting, so Studio Pool wasn't deleted.";
    expect(await askTool("delete_pool", { poolId: "studio" })).toEqual({
      status: "error",
      error: "pool_check_failed",
      message,
    });
    expect((await approvalError(card("pool-delete"))).message).toBe(message);
    expect(readAccountPool("studio")).toBeDefined();
  });

  it.each([
    ["a project", "Late Project", () => void createProject({ name: "Late Project", allowedPools: ["studio"] })],
    ["an agent", "coder", () => writeAgentPool("coder", "studio")],
    ["a harness", "Claude Code", () => writeHarnessPoolValue("claude", { poolId: "studio", accounts: [] })],
    ["an API key", "Late Key", () => void createApiKey({ name: "Late Key", poolId: "studio" })],
  ])("refuses the approval when %s starts using the pool after the card", async (_label, name, startUsing) => {
    expect(await askTool("delete_pool", { poolId: "studio" })).toMatchObject({ status: "pending" });
    startUsing();
    const refused = await approvalError(card("pool-delete"));
    expect(refused).toBeInstanceOf(PermissionRequestStaleError);
    expect(refused.message).toBe(`Studio Pool is still used by ${name}. Move them to another pool first.`);
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED]);
  });

  it.each([
    ["an account with an expired token", EXPIRED],
    ["a router's own connection", ROUTER],
  ])("refuses to take %s out of its last pool, asked and approved", async (_label, profileId) => {
    setPool("studio", "Studio Pool", [SHARED, profileId]);
    expect(await askTool("update_pool", { poolId: "studio", accountOrder: [SHARED] })).toMatchObject({
      error: "pool_remove_last_pool",
      orphanAccountIds: [profileId],
    });
    expect(askAccess).not.toHaveBeenCalled();

    const expectedRevision = readAccountPoolWithRevision("studio")?.revision ?? null;
    const update = card("pool-update", { expectedRevision, accountOrder: [SHARED] });
    expect(await approvalError(update)).toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED, profileId]);
  });

  it("refuses to take an account out of a pool while the accounts can't be read, asked and approved", async () => {
    setPool("studio", "Studio Pool", [SHARED, EXPIRED]);
    const expectedRevision = readAccountPoolWithRevision("studio")?.revision ?? null;
    writeAuthStore("{ not json");
    const message =
      "Arc couldn't check which accounts would be left in no pool, so Studio Pool wasn't changed. Try again in a moment.";
    expect(await askTool("update_pool", { poolId: "studio", accountOrder: [SHARED] })).toEqual({
      status: "error",
      error: "pool_check_failed",
      message,
    });
    const refused = await approvalError(card("pool-update", { expectedRevision, accountOrder: [SHARED] }));
    expect(refused.message).toBe(message);
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED, EXPIRED]);
  });

  it("changes no order while the accounts can't be read at the approval, and the card can be allowed again", async () => {
    setPool("studio", "Studio Pool", [EXPIRED, SHARED]);
    const expectedRevision = readAccountPoolWithRevision("studio")?.revision ?? null;
    const reorder = card("pool-update", {
      expectedRevision,
      accountOrder: [SHARED, EXPIRED],
      previousAccountOrder: [EXPIRED, SHARED],
      billsFirst: [SHARED],
    });
    writeAuthStore("{ not json");
    const refused = await approvalError(reorder);
    expect(refused.message).toContain("couldn't check how this pool's accounts bill");
    expect(refused).not.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")?.accountOrder).toEqual([EXPIRED, SHARED]);

    writeAuthStore();
    await applyPoolAssignRequest(reorder);
    expect(readAccountPool("studio")?.accountOrder).toEqual([SHARED, EXPIRED]);
  });

  it("refuses a delete while a pool's stored account list can't be read, and names the pool", async () => {
    openRoutingStoreHandle()
      ?.db.prepare("UPDATE account_pools SET account_order_json = ? WHERE id = 'studio'")
      .run("{ not json");
    const message = "Arc couldn't read Studio Pool's saved account list, so Studio Pool wasn't deleted.";
    expect(await askTool("delete_pool", { poolId: "studio" })).toEqual({
      status: "error",
      error: "pool_check_failed",
      message,
    });
    expect((await approvalError(card("pool-delete"))).message).toBe(message);
    expect(readAccountPool("studio")).toBeDefined();
  });

  it.each([
    ["projects", () => getPlayerOneDb().exec("ALTER TABLE projects RENAME TO projects_away")],
    ["agent pools", () => openRoutingStoreHandle()?.db.exec("ALTER TABLE agent_pools RENAME TO agent_pools_away")],
    ["API keys", () => getPlayerOneDb().exec("ALTER TABLE api_keys RENAME TO api_keys_away")],
  ])("raises no update card when the %s it would name can't be read", async (_label, breakStore) => {
    breakStore();
    expect(await askTool("update_pool", { poolId: "studio", name: "Studio 2" })).toEqual({
      status: "error",
      error: "pool_check_failed",
      message: "Arc couldn't check what uses Studio Pool, so it wasn't changed. Try again in a moment.",
    });
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("puts the other pools of each added account on a create's and an update's card", async () => {
    setPool("g1", "G1", [EXPIRED]);
    const accountOtherPools = {
      [SHARED]: ["Default Pool (instance default accounts)", "Studio Pool (studio)"],
      [EXPIRED]: ["G1 (g1)"],
    };
    await askTool("create_pool", { name: "New", accountOrder: [SHARED, EXPIRED, ROUTER_COPY] });
    expect(askAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ change: expect.objectContaining({ accountOtherPools }) }),
    );
    await askTool("update_pool", { poolId: "studio", accountOrder: [SHARED, EXPIRED] });
    expect(askAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({
        change: expect.objectContaining({ accountOtherPools: { [EXPIRED]: ["G1 (g1)"] } }),
      }),
    );
  });

  it("says on an update's card what it means for the bill, and names the accounts unless the caller is sandboxed", async () => {
    setPool("studio", "Studio Pool", [EXPIRED]);
    const asked = async (sandboxed: boolean) => {
      await askTool("update_pool", { poolId: "studio", accountOrder: [EXPIRED, SHARED] }, { sandboxed });
      const [input] = askAccess.mock.calls.at(-1) as unknown as [{ change: PoolAssignRequestChange }];
      return input.change;
    };
    const change = await asked(false);
    expect(change.billsAdded).toEqual([SHARED]);
    expect(Object.keys(change.accountNames ?? {}).toSorted()).toEqual([EXPIRED, SHARED].toSorted());
    const sandboxed = await asked(true);
    expect(sandboxed.billsAdded).toEqual([SHARED]);
    expect(sandboxed.accountNames).toBeUndefined();
  });

  it("puts the capabilities disabled before on an update's card", async () => {
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: [SHARED],
      strategy: { kind: "inherit" },
      disabledKinds: { chat: true, "web-search": true },
    });
    await askTool("update_pool", { poolId: "studio", disabledKinds: { "web-search": true } });
    expect(askAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        change: expect.objectContaining({
          disabledKinds: { "web-search": true },
          previousDisabledKinds: { chat: true, "web-search": true },
        }),
      }),
    );
  });

  it("names exclusive accounts by id in delete_pool and update_pool refusals when sandboxed", async () => {
    const namedId = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";
    writeAuthStore(
      JSON.stringify({
        version: 1,
        profiles: {
          ...PROFILES,
          [namedId]: {
            type: "api_key",
            provider: "anthropic",
            key: "sk-named", // secret-scan-ok -- inert test fixture
            metadata: { displayName: "Pat Work" },
          },
        },
      }),
    );
    setPool("studio", "Studio Pool", [SHARED, namedId]);

    const sandboxedDelete = await askTool("delete_pool", { poolId: "studio" }, { sandboxed: true });
    expect(sandboxedDelete).toMatchObject({
      status: "error",
      error: "pool_in_use",
      message: `${namedId} is only in this pool: add it to another pool or disconnect it first.`,
      users: [{ kind: "account", id: namedId, name: namedId }],
    });
    expect(JSON.stringify(sandboxedDelete)).not.toContain("Pat Work");

    const plainDelete = await askTool("delete_pool", { poolId: "studio" });
    expect(plainDelete).toMatchObject({
      status: "error",
      error: "pool_in_use",
      message: "Claude (Pat Work) is only in this pool: add it to another pool or disconnect it first.",
      users: [{ kind: "account", id: namedId, name: "Claude (Pat Work)" }],
    });

    const sandboxedUpdate = await askTool(
      "update_pool",
      { poolId: "studio", accountOrder: [SHARED] },
      { sandboxed: true },
    );
    expect(sandboxedUpdate).toMatchObject({
      status: "error",
      error: "pool_remove_last_pool",
      orphanAccountIds: [namedId],
      accounts: [{ id: namedId, name: namedId }],
    });
    expect(JSON.stringify(sandboxedUpdate)).not.toContain("Pat Work");

    const plainUpdate = await askTool("update_pool", { poolId: "studio", accountOrder: [SHARED] });
    expect(plainUpdate).toMatchObject({
      status: "error",
      error: "pool_remove_last_pool",
      orphanAccountIds: [namedId],
      accounts: [{ id: namedId, name: "Claude (Pat Work)" }],
    });
    expect(askAccess).not.toHaveBeenCalled();
  });

  it("refuses create_pool with harnessSignInRefs and delete_pool on pools with harness sign-ins when sandboxed", async () => {
    const signInRef = "google-antigravity:studio-pc~pat";
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: [SHARED],
      harnessSignInRefs: [signInRef],
      strategy: { kind: "inherit" },
    });

    const sandboxedCreate = await askTool(
      "create_pool",
      { name: "Client A", harnessSignInRefs: [signInRef] },
      { sandboxed: true },
    );
    expect(sandboxedCreate).toMatchObject({ status: "error", error: "sandboxed" });

    const sandboxedDelete = await askTool("delete_pool", { poolId: "studio" }, { sandboxed: true });
    expect(sandboxedDelete).toMatchObject({ status: "error", error: "sandboxed" });
    expect(askAccess).not.toHaveBeenCalled();

    // Unsandboxed callers keep raising the card on the same pool.
    const plainDelete = await askTool("delete_pool", { poolId: "studio" });
    expect(plainDelete).toMatchObject({ status: "pending", requiresConfirmation: true, harnessSignInCount: 1 });
    expect(askAccess).toHaveBeenCalledTimes(1);

    // Sandboxed create_pool without harnessSignInRefs and delete_pool without sign-ins still raise their cards.
    askAccess.mockClear();
    setPool("empty-signins", "Plain Pool", [SHARED]);
    const sandboxedPlainCreate = await askTool("create_pool", { name: "Client B" }, { sandboxed: true });
    expect(sandboxedPlainCreate).toMatchObject({ status: "pending", requiresConfirmation: true });
    const sandboxedPlainDelete = await askTool("delete_pool", { poolId: "empty-signins" }, { sandboxed: true });
    expect(sandboxedPlainDelete).toMatchObject({ status: "pending", requiresConfirmation: true });
    expect(askAccess).toHaveBeenCalledTimes(2);
  });
});
