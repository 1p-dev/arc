/**
 * `providers` action=set_order and the order in action=list, on real stores: the auth store, the pools in routing.db,
 * the gateway's own handlers and `resolveAuthProfileOrder`. Only the loopback socket is replaced.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { poolsHandlers } from "../../gateway/server-methods/pools.js";
import { providersHandlers } from "../../gateway/server-methods/providers.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { checkOnboardStatus } from "../auth-profiles/onboard-status.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { setAuthProfileOrder } from "../auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../providers/store.js";
import { applyPoolAssignRequest } from "../routing/pool-assign-request.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { createProvidersTool } from "./providers.js";
import { runRoutingPoolAction } from "./routing-pools.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const WORK = "anthropic:work";
const HOME = "anthropic:home";
const OPENAI = "openai:main";

const gateway = vi.hoisted(() => ({
  methods: [] as string[],
  failing: new Set<string>(),
  request: undefined as undefined | ((method: string, params: Record<string, unknown>) => Promise<unknown>),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        gateway.methods.push(method);
        if (gateway.failing.has(method)) {
          throw new Error(`${method} is unavailable`);
        }
        return await gateway.request?.(method, params);
      },
    }),
}));

vi.mock("./account-usage-load.js", () => ({ readAccountUsage: () => () => ({ reported: false }) }));

let dir = "";
let agentDir = "";
const savedEnv = { state: process.env.PLAYER_ONE_STATE_DIR, agent: process.env.PLAYER_ONE_AGENT_DIR };

/** Run one of the gateway's own handlers and give back what it answers. */
async function handle(handler: GatewayRequestHandler, params: Record<string, unknown>): Promise<unknown> {
  let answer: unknown;
  await handler({
    params,
    client: null,
    context: {},
    respond: (ok: boolean, payload: unknown, error?: { message?: string }) => {
      if (!ok) {
        throw new Error(error?.message ?? "refused");
      }
      answer = payload;
    },
  } as unknown as Parameters<GatewayRequestHandler>[0]);
  return answer;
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

/** The order the router tries this provider's accounts in, from the stores as they are now. */
function triedOrder(poolId?: string): string[] {
  clearRuntimeAuthProfileStoreSnapshots();
  return resolveAuthProfileOrder({
    cfg: {},
    store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
    provider: "anthropic",
    ...(poolId ? { poolId } : {}),
  });
}

function storedList(): string[] | undefined {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).order?.anthropic;
}

async function call(params: Record<string, unknown>, sandboxed?: boolean) {
  const tool = createProvidersTool({ agentId: "main", ...(sandboxed ? { sandboxed } : {}) });
  return (await tool.execute("call", params)) as Record<string, unknown>;
}

const setOrder = (order?: string[], sandboxed?: boolean) =>
  call({ action: "set_order", provider: "anthropic", ...(order ? { order } : {}) }, sandboxed);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "providers-set-order-"));
  agentDir = path.join(dir, "agents", "default", "agent");
  mkdirSync(agentDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = dir;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        [WORK]: { type: "api_key", provider: "anthropic", key: "test-work" }, // secret-scan-ok -- inert test fixture
        [HOME]: { type: "api_key", provider: "anthropic", key: "test-home" }, // secret-scan-ok -- inert test fixture
        [OPENAI]: { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok -- inert test fixture
      },
      order: { anthropic: [WORK, HOME] },
    }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setSessionsDbPathForTests(path.join(dir, "sessions.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  gateway.methods.length = 0;
  gateway.failing.clear();
  gateway.request = async (method, params) => {
    switch (method) {
      case "onboard.status":
        clearRuntimeAuthProfileStoreSnapshots();
        return checkOnboardStatus(dir);
      case "pools.list":
        return await handle(poolsHandlers["pools.list"], params);
      case "providers.setAccountOrder":
        return await handle(providersHandlers["providers.setAccountOrder"], params);
      case "providers.usedFor":
        return { ok: true, stepOpen: false, rows: [] };
      default:
        return {};
    }
  };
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
  clearRuntimeAuthProfileStoreSnapshots();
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
  rmSync(dir, { recursive: true, force: true });
});

describe("which list the router reads", () => {
  it("reads the pool's order, whatever the provider's own list says", async () => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [HOME, OPENAI, WORK]);
    expect(triedOrder()).toEqual([HOME, WORK]);
    await setAuthProfileOrder({ agentDir, provider: "anthropic", order: [WORK, HOME] });
    expect(storedList()).toEqual([WORK, HOME]);
    expect(triedOrder()).toEqual([HOME, WORK]);
  });

  it("reads the provider's own list only while no pool is stored", () => {
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();
    expect(triedOrder()).toEqual([WORK, HOME]);
  });
});

describe("providers action=set_order", () => {
  beforeEach(() => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [HOME, OPENAI, WORK]);
    setPool("studio", "Studio", [WORK]);
  });

  it("without `order`, shows each pool's own order of the provider's accounts", async () => {
    const answer = await setOrder();
    expect(answer).toMatchObject({
      status: "ok",
      provider: "anthropic",
      pools: [
        { poolId: "default", poolName: "Default Pool", order: [HOME, WORK] },
        { poolId: "studio", poolName: "Studio", order: [WORK] },
      ],
    });
    expect(answer).not.toHaveProperty("currentOrder");
    expect((answer.pools as Array<{ order: string[] }>)[0]?.order).toEqual(triedOrder());
  });

  it("with `order`, changes nothing, says so and hands back the update_pool call", async () => {
    const answer = await setOrder([WORK, HOME]);
    expect(answer).toMatchObject({
      status: "error",
      error: "use_update_pool",
      calls: [{ tool: "routing", action: "update_pool", poolId: "default", accountOrder: [WORK, OPENAI, HOME] }],
    });
    expect(answer.message).toContain("Nothing was changed");
    expect(gateway.methods).not.toContain("providers.setAccountOrder");
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([HOME, OPENAI, WORK]);
    expect(storedList()).toEqual([WORK, HOME]);
    expect(triedOrder()).toEqual([HOME, WORK]);
  });

  it("hands back a call that sets that order once the operator approves its card", async () => {
    const { calls } = (await setOrder([WORK])) as { calls: Array<Record<string, unknown>> };
    expect(calls).toHaveLength(1);
    const { poolId, accountOrder } = calls[0];
    const asked: PoolAssignRequestChange[] = [];
    const sessionKey = "agent:main:aa:chat-1";
    const answer = await runRoutingPoolAction(
      "update_pool",
      { poolId, accountOrder },
      {
        sessionKey,
        operatorDeviceTurn: { sessionKey, origin: { origin: "operator", passedOn: false } },
        askAccess: async ({ change }) => {
          asked.push(change as PoolAssignRequestChange);
          return { ok: true, requestId: "req-1", question: "Confirm", message: "Waiting.", alreadyAsked: false };
        },
      },
    );
    expect(answer).toMatchObject({ status: "pending", poolId: "default" });
    expect(triedOrder()).toEqual([HOME, WORK]);
    await applyPoolAssignRequest(asked[0]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual([WORK, OPENAI, HOME]);
    expect(triedOrder()).toEqual([WORK, HOME]);
    expect(triedOrder("studio")).toEqual([WORK]);
  });

  it("says an order the pools already have is in place, with no call to make", async () => {
    const answer = await setOrder([HOME, WORK]);
    expect(answer).toMatchObject({ status: "ok", changed: false });
    expect(answer).not.toHaveProperty("calls");
  });

  it("hands no call for a pool whose stored settings can't be read in full", async () => {
    gateway.request = async (method) =>
      method === "onboard.status"
        ? checkOnboardStatus(dir)
        : { pools: [{ id: "default", name: "Default Pool", accountOrder: [HOME, WORK], revision: null }] };
    const answer = await setOrder([WORK, HOME]);
    expect(answer).toMatchObject({ status: "error", error: "use_update_pool", needsRepair: ["Default Pool"] });
    expect(answer).not.toHaveProperty("calls");
  });

  it("hands a sandboxed caller no call, and points to the operator's page", async () => {
    const shown = (await setOrder(undefined, true)) as { pools: Array<{ order: string[] }> };
    const answer = await setOrder((shown.pools[0]?.order ?? []).toReversed(), true);
    expect(answer).toMatchObject({ status: "error", error: "use_update_pool" });
    expect(answer).not.toHaveProperty("calls");
    expect(answer.message).toContain("Accounts & Pools");
  });

  it("refuses an account the provider doesn't have", async () => {
    expect(await setOrder([OPENAI])).toMatchObject({ status: "error", error: "invalid_params" });
  });

  it("gives no order when the pools can't be read", async () => {
    gateway.failing.add("pools.list");
    const answer = await setOrder();
    expect(answer.status).toBe("error");
    expect(JSON.stringify(answer)).not.toContain(WORK);
  });
});

describe("while routing.db can't be opened", () => {
  beforeEach(() => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [HOME, OPENAI]);
    setPool("studio", "Studio", [WORK]);
    // A folder where the file belongs: the store can't open, and the gateway's own `pools.list` still answers.
    mkdirSync(path.join(dir, "unopened.db"));
    setRoutingDbPathForTests(path.join(dir, "unopened.db"));
  });

  it("list says the order is unknown", async () => {
    const answer = await call({ action: "list" });
    expect(answer).toMatchObject({ status: "ok", poolsUnread: true });
    expect(answer).not.toHaveProperty("pools");
  });

  it.each([{ order: undefined }, { order: [WORK, HOME] }])(
    "set_order with $order shows no order and hands no call",
    async ({ order }) => {
      const answer = await setOrder(order);
      expect(answer.status).toBe("error");
      expect(answer.message).toContain("could not be read");
      expect(answer).not.toHaveProperty("pools");
      expect(answer).not.toHaveProperty("calls");
    },
  );
});

describe("providers action=list", () => {
  it("gives each pool's order, and no per-provider list", async () => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [HOME, OPENAI, WORK]);
    const answer = await call({ action: "list" });
    expect(answer).toMatchObject({
      status: "ok",
      pools: [{ poolId: "default", poolName: "Default Pool", order: [HOME, OPENAI, WORK] }],
    });
    expect(answer).not.toHaveProperty("accountOrder");
  });

  it("still lists the accounts when the pools can't be read, and says the order is unknown", async () => {
    gateway.failing.add("pools.list");
    const answer = await call({ action: "list" });
    expect(answer).toMatchObject({ status: "ok", poolsUnread: true });
    expect(answer).not.toHaveProperty("pools");
    expect((answer.accounts as unknown[]).length).toBe(3);
  });
});
