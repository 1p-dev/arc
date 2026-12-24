import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAccountAddTarget, writeAccountAddTarget } from "../../agents/routing/pool-membership.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { poolsHandlers } from "./pools.js";
import type { GatewayClient } from "./types.js";

/**
 * D-1207 (Frank, 7 Dec 2026): no pool method leaves an account in no pool. Removing one from its last pool is a
 * disconnect, which the Accounts page confirms and runs through `onboard.auth.remove`; these methods refuse with
 * `pool_remove_last_pool` naming the accounts and change nothing.
 */

const members = vi.hoisted(() => ({ current: [] as Array<{ id: string; routerCopy?: boolean }> }));

vi.mock("../../agents/auth-profiles/pool-members.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/pool-members.js")>()),
  listPoolMemberCandidates: () => members.current,
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
}));

type Result = {
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: {
    code?: string;
    message?: string;
    details?: { accounts?: unknown; poolsByAccount?: Record<string, Array<{ id: string; name: string }>> };
  };
};

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

async function invoke(method: keyof typeof poolsHandlers, params: Record<string, unknown> = {}): Promise<Result> {
  let result: Result = { ok: false };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = { ok, payload: payload as Record<string, unknown> | undefined, error: error as Result["error"] };
    },
    client: OPERATOR_CLIENT,
    context: {} as never,
    req: { id: "1", method, params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

function pool(id: string, accountOrder: string[]) {
  writeAccountPool({
    id,
    name: id === DEFAULT_ACCOUNT_POOL_ID ? "Default Pool" : id.toUpperCase(),
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

const order = (id: string) => readAccountPool(id)?.accountOrder;

describe("pool membership methods (D-1207)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "t1207-pools-membership-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    members.current = [
      { id: "anthropic:a" },
      { id: "anthropic:g1" },
      { id: "openai:b" },
      { id: "anthropic:via:cliproxy:a1", routerCopy: true },
    ];
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a", "openai:b", "anthropic:via:cliproxy:a1"]);
    pool("g1", ["anthropic:g1", "anthropic:a"]);
    pool("studio", ["openai:b"]);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("removes an account from one pool only, leaving it in the others", async () => {
    const res = await invoke("pools.removeAccount", { profileId: "anthropic:a", poolId: DEFAULT_ACCOUNT_POOL_ID });
    expect(res).toMatchObject({ ok: true, payload: { removedFrom: ["default"] } });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b", "anthropic:via:cliproxy:a1"]);
    expect(order("g1")).toEqual(["anthropic:g1", "anthropic:a"]);
  });

  it("refuses the last pool, naming the account and its live pools, and changes nothing", async () => {
    const res = await invoke("pools.removeAccount", { profileId: "anthropic:g1", poolId: "g1" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("pool_remove_last_pool");
    expect(res.error?.details?.accounts).toEqual([{ id: "anthropic:g1" }]);
    expect(res.error?.details?.poolsByAccount).toEqual({
      "anthropic:g1": [{ id: "g1", name: "G1" }],
    });
    expect(order("g1")).toEqual(["anthropic:g1", "anthropic:a"]);
  });

  it("refuses 'also remove it from those' when that takes every pool it's in", async () => {
    const res = await invoke("pools.removeAccount", {
      profileId: "openai:b",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      alsoFromPoolIds: ["studio"],
    });
    expect(res.error?.code).toBe("pool_remove_last_pool");
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toContain("openai:b");
    expect(order("studio")).toEqual(["openai:b"]);
  });

  it("applies 'also remove it from those' when another pool keeps it", async () => {
    pool("studio", ["openai:b", "anthropic:a"]);
    const res = await invoke("pools.removeAccount", {
      profileId: "anthropic:a",
      poolId: "g1",
      alsoFromPoolIds: [DEFAULT_ACCOUNT_POOL_ID],
    });
    expect(res.ok).toBe(true);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).not.toContain("anthropic:a");
    expect(order("studio")).toEqual(["openai:b", "anthropic:a"]);
  });

  it("names a router copy in its last pool as one, so the page can send the operator to the router", async () => {
    const res = await invoke("pools.removeAccount", {
      profileId: "anthropic:via:cliproxy:a1",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    expect(res.error?.details?.accounts).toEqual([{ id: "anthropic:via:cliproxy:a1", routerCopy: true }]);
  });

  it("refuses a pool edit (settings picker, drag out) that would leave accounts in no pool", async () => {
    const res = await invoke("pools.update", { id: "g1", accountOrder: ["anthropic:a"] });
    expect(res.error?.code).toBe("pool_remove_last_pool");
    expect(res.error?.details?.accounts).toEqual([{ id: "anthropic:g1" }]);
    expect(order("g1")).toEqual(["anthropic:g1", "anthropic:a"]);
  });

  it("applies an edit that only drops accounts other pools keep, Default included", async () => {
    const res = await invoke("pools.update", { id: DEFAULT_ACCOUNT_POOL_ID, accountOrder: ["openai:b"] });
    expect(res.error?.details?.accounts).toEqual([{ id: "anthropic:via:cliproxy:a1", routerCopy: true }]);
    const ok = await invoke("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["openai:b", "anthropic:via:cliproxy:a1"],
    });
    expect(ok.ok).toBe(true);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b", "anthropic:via:cliproxy:a1"]);
  });

  it("refuses deleting a pool whose accounts are in no other pool with pool_in_use and refuses legacy moveOrphansTo", async () => {
    const refused = await invoke("pools.delete", { id: "g1" });
    expect(refused.error?.code).toBe("pool_in_use");
    expect(refused.payload).toMatchObject({
      ok: false,
      code: "pool_in_use",
      poolId: "g1",
      users: [{ kind: "account", id: "anthropic:g1" }],
    });
    expect(readAccountPool("g1")).toBeDefined();

    const moved = await invoke("pools.delete", { id: "g1", moveOrphansTo: "default" });
    expect(moved.ok).toBe(false);
    expect(moved.error?.code).toBe("invalid_params");
    expect(readAccountPool("g1")).toBeDefined();
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:b", "anthropic:via:cliproxy:a1"]);

    // Once the account is moved into Default Pool first, deleting g1 succeeds.
    const added = await invoke("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["anthropic:a", "openai:b", "anthropic:via:cliproxy:a1", "anthropic:g1"],
    });
    expect(added.ok).toBe(true);
    const deleted = await invoke("pools.delete", { id: "g1" });
    expect(deleted.ok).toBe(true);
    expect(readAccountPool("g1")).toBeUndefined();
  });

  it("deletes a pool whose accounts all sit in another pool, and clears an add target naming it", async () => {
    writeAccountAddTarget("studio");
    const res = await invoke("pools.delete", { id: "studio" });
    expect(res.ok).toBe(true);
    expect(readAccountAddTarget()).toBeUndefined();
  });

  it("sets and clears the Add dialog's target pool and canonicalises provider card ids", async () => {
    const set = await invoke("pools.setAddTarget", { poolId: "g1" });
    expect(set).toMatchObject({ ok: true, payload: { target: { poolId: "g1" } } });
    expect(readAccountAddTarget()?.poolId).toBe("g1");

    const claudeCard = await invoke("pools.setAddTarget", { poolId: "g1", providerId: "claude-code" });
    expect(claudeCard).toMatchObject({ ok: true, payload: { target: { poolId: "g1", providerId: "anthropic" } } });
    expect(readAccountAddTarget()?.providerId).toBe("anthropic");

    const codexCard = await invoke("pools.setAddTarget", { poolId: "g1", providerId: "codex" });
    expect(codexCard).toMatchObject({ ok: true, payload: { target: { poolId: "g1", providerId: "openai-codex" } } });

    const copilotTokenCard = await invoke("pools.setAddTarget", { poolId: "g1", providerId: "github-copilot-token" });
    expect(copilotTokenCard).toMatchObject({
      ok: true,
      payload: { target: { poolId: "g1", providerId: "github-copilot" } },
    });

    const missing = await invoke("pools.setAddTarget", { poolId: "nope" });
    expect(missing.ok).toBe(false);
    await invoke("pools.setAddTarget", { poolId: null });
    expect(readAccountAddTarget()).toBeUndefined();
  });

  it("keeps an account when another request adds it to a second pool before removeAccount runs", async () => {
    // anthropic:g1 starts in g1 only; another request adds it to Default Pool before the remove from g1 arrives.
    const added = await invoke("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["anthropic:a", "openai:b", "anthropic:via:cliproxy:a1", "anthropic:g1"],
    });
    expect(added.ok).toBe(true);

    const removed = await invoke("pools.removeAccount", { profileId: "anthropic:g1", poolId: "g1" });
    expect(removed).toMatchObject({ ok: true, payload: { removedFrom: ["g1"] } });
    expect(order("g1")).toEqual(["anthropic:a"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toContain("anthropic:g1");
  });

  it("reports unpooled eligible accounts on pools.list and clears them once placed via pools.update (T-1215)", async () => {
    members.current = [...members.current, { id: "anthropic:via:cliproxy:a9", routerCopy: true }];
    const before = await invoke("pools.list");
    expect(before.ok).toBe(true);
    expect(before.payload?.unpooledProfileIds).toEqual(["anthropic:via:cliproxy:a9"]);

    // Setting an Add target records pre-existing unpooled accounts in `excludeIds` so they cannot steal it.
    const set = await invoke("pools.setAddTarget", { poolId: "g1", providerId: "claude-code" });
    expect(set.ok).toBe(true);
    expect(readAccountAddTarget()?.excludeIds).toEqual(["anthropic:via:cliproxy:a9"]);

    // Placing the unrouted account into G1 clears `unpooledProfileIds` while keeping Default unchanged.
    const placed = await invoke("pools.update", {
      id: "g1",
      accountOrder: ["anthropic:g1", "anthropic:a", "anthropic:via:cliproxy:a9"],
    });
    expect(placed.ok).toBe(true);

    const after = await invoke("pools.list");
    expect(after.ok).toBe(true);
    expect(after.payload?.unpooledProfileIds).toEqual([]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).not.toContain("anthropic:via:cliproxy:a9");
  });
});
