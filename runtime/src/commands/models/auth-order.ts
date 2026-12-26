import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { type AuthProfileStore, ensureAuthProfileStore, setAuthProfileOrder } from "../../agents/auth-profiles.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/model-selection.js";
import { isRoutingStoreAvailable } from "../../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, listAccountPools } from "../../agents/routing/pools-store.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { normalizeStringEntries } from "../../shared/string-normalization.js";
import { shortenHomePath } from "../../utils.js";
import { loadModelsConfig } from "./load-config.js";
import { resolveKnownAgentId } from "./shared.js";

function resolveTargetAgent(
  cfg: Awaited<ReturnType<typeof loadModelsConfig>>,
  raw?: string,
): {
  agentId: string;
  agentDir: string;
} {
  const agentId = resolveKnownAgentId({ cfg, rawAgentId: raw }) ?? resolveDefaultAgentId(cfg);
  const agentDir = resolveAgentDir(cfg, agentId);
  return { agentId, agentDir };
}

function describeOrder(store: AuthProfileStore, provider: string): string[] {
  const providerKey = normalizeProviderId(provider);
  const order = store.order?.[providerKey];
  return Array.isArray(order) ? order : [];
}

type PoolOrder = { poolId: string; poolName: string; order: string[] };

/** What sets the order this provider's accounts are tried in: the account pools, or the stored list while there are none. */
type OrderSource = { from: "pools"; pools: PoolOrder[] } | { from: "list" } | { from: "unknown" };

function readOrderSource(store: AuthProfileStore, provider: string): OrderSource {
  if (!isRoutingStoreAvailable()) {
    return { from: "unknown" };
  }
  let pools: ReturnType<typeof listAccountPools>;
  try {
    pools = listAccountPools();
  } catch {
    return { from: "unknown" };
  }
  // `resolveAuthProfileOrder` falls back to the stored list only while Default Pool isn't stored.
  if (!pools.some((pool) => pool.id === DEFAULT_ACCOUNT_POOL_ID)) {
    return { from: "list" };
  }
  const key = normalizeProviderIdForAuth(provider);
  const isOfProvider = (id: string) => normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "") === key;
  return {
    from: "pools",
    pools: pools
      .map((pool) => ({ poolId: pool.id, poolName: pool.name, order: pool.accountOrder.filter(isOfProvider) }))
      .filter((pool) => pool.order.length > 0),
  };
}

const POOLS_UNREAD =
  "The account pools couldn't be read, so the order accounts are tried in is unknown. Check them in Admin → Accounts & Pools.";

/** The lines that say which order is used, when it isn't the stored list. */
function describeOrderSource(source: OrderSource, provider: string): string[] {
  if (source.from === "list") {
    return [];
  }
  if (source.from === "unknown") {
    return [POOLS_UNREAD];
  }
  return [
    "Chats try accounts in their account pool's order:",
    ...(source.pools.length > 0
      ? source.pools.map((pool) => `${pool.poolName}: ${pool.order.join(", ")}`)
      : [`No pool holds an account of ${provider}.`]),
    "Change it in Admin → Accounts & Pools, or ask an agent to change it, which you approve on a card.",
  ];
}

async function resolveAuthOrderContext(opts: { provider: string; agent?: string }, runtime: RuntimeEnv) {
  const rawProvider = opts.provider?.trim();
  if (!rawProvider) {
    throw new Error("Missing --provider.");
  }
  const provider = normalizeProviderId(rawProvider);
  const cfg = await loadModelsConfig({ commandName: "models auth-order", runtime });
  const { agentId, agentDir } = resolveTargetAgent(cfg, opts.agent);
  return { cfg, agentId, agentDir, provider };
}

export async function modelsAuthOrderGetCommand(
  opts: { provider: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
) {
  const { agentId, agentDir, provider } = await resolveAuthOrderContext(opts, runtime);
  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  const order = describeOrder(store, provider);
  const source = readOrderSource(store, provider);

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      agentDir,
      provider,
      authStorePath: shortenHomePath(`${agentDir}/auth-profiles.json`),
      order: order.length > 0 ? order : null,
      orderFrom: source.from,
      ...(source.from === "pools" ? { pools: source.pools } : {}),
    });
    return;
  }

  runtime.log(`Agent: ${agentId}`);
  runtime.log(`Provider: ${provider}`);
  runtime.log(`Auth file: ${shortenHomePath(`${agentDir}/auth-profiles.json`)}`);
  const label =
    source.from === "pools" ? "Order override (chats follow their account pool's order instead)" : "Order override";
  runtime.log(`${label}: ${order.length > 0 ? order.join(", ") : "(none)"}`);
  describeOrderSource(source, provider).forEach((line) => runtime.log(line));
}

export async function modelsAuthOrderClearCommand(opts: { provider: string; agent?: string }, runtime: RuntimeEnv) {
  const { agentId, agentDir, provider } = await resolveAuthOrderContext(opts, runtime);
  const updated = await setAuthProfileOrder({
    agentDir,
    provider,
    order: null,
  });
  if (!updated) {
    throw new Error("Failed to update auth-profiles.json (lock busy?).");
  }

  runtime.log(`Agent: ${agentId}`);
  runtime.log(`Provider: ${provider}`);
  runtime.log("Cleared per-agent order override.");
  describeOrderSource(readOrderSource(updated, provider), provider).forEach((line) => runtime.log(line));
}

export async function modelsAuthOrderSetCommand(
  opts: { provider: string; agent?: string; order: string[] },
  runtime: RuntimeEnv,
) {
  const { agentId, agentDir, provider } = await resolveAuthOrderContext(opts, runtime);

  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  const source = readOrderSource(store, provider);
  if (source.from !== "list") {
    throw new Error(["Nothing was changed.", ...describeOrderSource(source, provider)].join("\n"));
  }
  const providerKey = provider;
  const requested = normalizeStringEntries(opts.order ?? []);
  if (requested.length === 0) {
    throw new Error("Missing profile ids. Provide one or more profile ids.");
  }

  for (const profileId of requested) {
    const cred = store.profiles[profileId];
    if (!cred) {
      throw new Error(`Auth profile "${profileId}" not found in ${agentDir}.`);
    }
    if (normalizeProviderId(cred.provider) !== providerKey) {
      throw new Error(`Auth profile "${profileId}" is for ${cred.provider}, not ${provider}.`);
    }
  }

  const updated = await setAuthProfileOrder({
    agentDir,
    provider,
    order: requested,
  });
  if (!updated) {
    throw new Error("Failed to update auth-profiles.json (lock busy?).");
  }

  runtime.log(`Agent: ${agentId}`);
  runtime.log(`Provider: ${provider}`);
  runtime.log(`Order override: ${describeOrder(updated, provider).join(", ")}`);
}
