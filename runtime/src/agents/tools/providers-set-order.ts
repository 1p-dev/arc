/**
 * The order accounts are tried in, for the `providers` tool: `list` shows it and `set_order` answers from it.
 *
 * The router reads that order from the account pool (`auth-profiles/order.ts`), so it is read here from `pools.list`
 * and never from the auth store's per-provider list. `set_order` writes nothing: a pool's order says who pays first, so
 * it changes through `routing` action=update_pool, which asks the operator on a card. Given an order, it answers with
 * the update_pool call to make. That call replaces the pool's whole list, so it carries every account of the pool.
 */
import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";
import { isRoutingStoreAvailable } from "../routing/pool-fence-seen.js";
import type { AccountPool } from "../routing/pools-store.js";
import { stripSandboxedAccountRow } from "./providers-sandbox-emails.js";

type Client = Pick<LoopbackGatewayClient, "request">;

export type PoolOrder = {
  poolId: string;
  poolName: string;
  order: string[];
  /** Some stored settings of the pool can't be read, so its order may be incomplete. */
  needsRepair?: true;
};

const POOLS_PAGE = "Admin → Accounts & Pools";

export const POOL_ORDER_NOTE =
  "A pool fails over through its accounts in its own `order`, first to last, passing over one that is off, cooling or used only when picked. The account a new chat starts on follows the placement setting (`routing` action=pools shows a pool's own `placement`): `spread`, the default, takes the one with the most room and uses the order only between equals; `fill` takes the first in the order that isn't at its limit; `soonest-refill` (Soonest refill first, set per pool): new work goes to the account whose weekly or monthly window refills soonest, skipping accounts at or near their 5-hour limit.";

function requirePoolsStore(): void {
  if (!isRoutingStoreAvailable()) {
    throw new Error("The account pools could not be read, so the order accounts are tried in is unknown.");
  }
}

/**
 * Every pool's account order as the gateway holds it. Throws when the pools can't be read: `pools.list` still answers
 * then, with a Default Pool put together from every stored account, so the store itself is asked before and after.
 */
export async function readPoolOrders(client: Client): Promise<PoolOrder[]> {
  requirePoolsStore();
  const payload = await client.request<{ pools?: Array<AccountPool & { revision?: string | null }> }>("pools.list", {});
  if (!Array.isArray(payload?.pools)) {
    throw new Error("The account pools could not be read, so the order accounts are tried in is unknown.");
  }
  requirePoolsStore();
  return payload.pools.map((pool) => ({
    poolId: pool.id,
    poolName: pool.name,
    order: pool.accountOrder,
    ...(pool.revision === null ? { needsRepair: true as const } : {}),
  }));
}

/** `pool` with the accounts in `ids` put in the order asked for, in the places they already hold among the others. */
function withOrder(pool: readonly string[], ids: ReadonlySet<string>, asked: readonly string[]): string[] {
  const held = pool.filter((id) => ids.has(id));
  const next = [...asked.filter((id) => held.includes(id)), ...held.filter((id) => !asked.includes(id))];
  return pool.map((id) => (ids.has(id) ? (next.shift() ?? id) : id));
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** What `set_order` answers for an order the caller asked for. Nothing is written. */
function answerAskedOrder(params: {
  provider: string;
  pools: readonly PoolOrder[];
  accountIds: ReadonlySet<string>;
  asked: readonly string[];
  sandboxed: boolean;
}) {
  const { provider, pools, accountIds, asked, sandboxed } = params;
  const inNoPool = asked.filter((id) => !pools.some((pool) => pool.order.includes(id)));
  const needsRepair = pools.filter((pool) => pool.needsRepair).map((pool) => pool.poolName);
  const calls = pools
    .filter((pool) => !pool.needsRepair)
    .map((pool) => ({ pool, accountOrder: withOrder(pool.order, accountIds, asked) }))
    .filter(({ pool, accountOrder }) => accountOrder.some((id, index) => id !== pool.order[index]))
    .map(({ pool, accountOrder }) => ({
      tool: "routing",
      action: "update_pool",
      poolId: pool.poolId,
      accountOrder,
    }));
  const shown = pools
    .map((pool) => ({ ...pool, order: pool.order.filter((id) => accountIds.has(id)) }))
    .filter((pool) => pool.order.length > 0 || pool.needsRepair);
  const facts = {
    provider,
    pools: shown,
    ...(inNoPool.length > 0 ? { inNoPool } : {}),
    ...(needsRepair.length > 0 ? { needsRepair } : {}),
  };
  if (calls.length === 0 && inNoPool.length === 0 && needsRepair.length === 0) {
    return { status: "ok", changed: false, ...facts, note: `The pools already have this order. ${POOL_ORDER_NOTE}` };
  }
  const next = [
    ...(calls.length > 0
      ? [
          sandboxed
            ? `The operator can set the order on ${POOLS_PAGE}.`
            : "To set it, load `routing` and make the call in `calls` for each pool you mean, as it is: `accountOrder` is the pool's whole list, and an account left out would leave the pool. Make it right away, and run set_order again first if the pool may have changed. Each call asks the operator on a card, and the order changes only once they approve.",
        ]
      : []),
    ...(inNoPool.length > 0
      ? [
          `${inNoPool.join(", ")} is in no pool's list, so no order applies to it. The operator adds accounts to a pool on ${POOLS_PAGE}.`,
        ]
      : []),
    ...(needsRepair.length > 0
      ? [`${needsRepair.join(", ")} has stored settings that can't be read; the operator repairs it on ${POOLS_PAGE}.`]
      : []),
  ];
  return {
    ...err(
      "use_update_pool",
      `Nothing was changed: set_order doesn't write. Accounts are tried in their pool's order. ${next.join(" ")}`,
    ),
    ...facts,
    ...(calls.length > 0 && !sandboxed ? { calls } : {}),
  };
}

/** `providers` action=set_order. */
export async function executeSetOrder(client: Client, params: Record<string, unknown>, ctx: { sandboxed: boolean }) {
  const provider = typeof params.provider === "string" ? params.provider.trim() : "";
  if (!provider) {
    return err("invalid_params", "set_order needs `provider`: the provider whose accounts to order (see action=list).");
  }
  const [status, pools] = await Promise.all([
    client.request<{ providers?: Array<Record<string, unknown>> }>("onboard.status", {}),
    readPoolOrders(client),
  ]);
  // A sign-in kept on a computer (`type: "machine"`) is never in a pool's account order.
  const accounts = (status?.providers ?? []).filter(
    (account) => String(account.provider).toLowerCase() === provider.toLowerCase() && account.type !== "machine",
  );
  const accountIds = new Set(accounts.map((account) => String(account.id)));
  if (accountIds.size === 0) {
    return err(
      "not_found",
      `No accounts of provider "${provider}" that a pool can order. Use action=list to see providers and accounts.`,
    );
  }
  const asked = Array.isArray(params.order)
    ? [...new Set(params.order.map((id) => String(id).trim()).filter(Boolean))]
    : [];
  if (asked.length === 0) {
    return {
      status: "ok",
      provider,
      accounts: ctx.sandboxed ? accounts.map(stripSandboxedAccountRow) : accounts,
      pools: pools
        .map((pool) => ({ ...pool, order: pool.order.filter((id) => accountIds.has(id)) }))
        .filter((pool) => pool.order.length > 0 || pool.needsRepair),
      note: `\`pools\` holds this provider's accounts in the order each pool tries them. ${POOL_ORDER_NOTE} Pass \`order\` to get the \`routing\` update_pool call that changes it.`,
    };
  }
  const unknown = asked.filter((id) => !accountIds.has(id));
  if (unknown.length > 0) {
    return err(
      "invalid_params",
      `Unknown account id(s) for ${provider}: ${unknown.join(", ")}. Valid ids: ${[...accountIds].join(", ")}.`,
    );
  }
  return answerAskedOrder({ provider, pools, accountIds, asked, sandboxed: ctx.sandboxed });
}
