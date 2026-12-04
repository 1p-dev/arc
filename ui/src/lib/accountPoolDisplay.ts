import type { AccountPool, AccountPoolStrategy } from "@/gateway/accountPools";
import { isCliProxyRouterProviderId } from "@/gateway/routerPanelApi";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import { providerDisplayName } from "@/lib/provider-display";
import {
  routerAccountFamilyLabel,
  routerAccountLogoId,
  routerPlanName,
  type RouterAccountFacts,
} from "@/lib/routerDerivedAccount";

/**
 * Pure display, flat-ordering, and filter helpers for Admin > Accounts & Pools.
 *
 * Every function here is pure (no I/O, no wall clock) so the flat list,
 * optional filter bar, and Routers connection block agree on identity, tags,
 * and ordering without leaking internal profile IDs or `via:cliproxy:a1` keys.
 */

export const ACCOUNT_FILTER_THRESHOLD = 6;

export type VirtualAccountVia = {
  adapter: string;
  connectionProfileId: string;
  prefix: string;
  ref: string;
  label: string;
};

export type PoolAccountDescriptor = {
  id: string;
  provider: string;
  canonicalProvider?: string;
  customName?: string;
  account?: { email?: string; planLabel?: string };
  routerType?: "cliproxy";
  routerAccount?: RouterAccountFacts;
  via?: VirtualAccountVia;
  machineSignIn?: { nodeId: string; status: string; plan?: string; computer?: string };
  baseUrl?: string;
  keyless?: true;
};

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Parse a `via` transport binding from `onboard.status` (P1/P2 virtual accounts). */
export function parseVirtualVia(raw: unknown): VirtualAccountVia | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const adapter = nonEmpty(rec.adapter);
  const connectionProfileId = nonEmpty(rec.connectionProfileId);
  const prefix = nonEmpty(rec.prefix);
  const ref = nonEmpty(rec.ref);
  const label = nonEmpty(rec.label);
  if (!adapter || !label) return undefined;
  return {
    adapter,
    connectionProfileId: connectionProfileId ?? `${adapter}:default`,
    prefix: prefix ?? "",
    ref: ref ?? "",
    label,
  };
}

/** True when an account routes through a VirtualAccountAdapter (`via`) or legacy `routerAccount`. */
export function isViaAccount(info: Pick<PoolAccountDescriptor, "via" | "routerAccount">): boolean {
  return Boolean(info.via || info.routerAccount);
}

/** True for a router's own connection entry (`cliproxy:default`), shown in the Routers block at the bottom. */
export function isRouterConnectionRow(
  info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider" | "routerType" | "routerAccount" | "via">,
): boolean {
  if (isViaAccount(info)) return false;
  return info.routerType === "cliproxy" || isCliProxyRouterProviderId(info.canonicalProvider ?? info.provider);
}

/** Upstream service key for filtering and logo lookup (`anthropic`, `openai-codex`, `google-antigravity`, ...). */
export function accountServiceKey(info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider" | "routerAccount">): string {
  if (info.routerAccount) {
    const type = info.routerAccount.type?.trim().toLowerCase() ?? "";
    if (type === "antigravity") return "google-antigravity";
    return routerAccountLogoId(info.routerAccount.type) ?? info.provider.toLowerCase();
  }
  return (info.canonicalProvider ?? info.provider).toLowerCase();
}

/** Logo key for ProviderLogo. Always shows the upstream service brand, never the router's logo on synced accounts. */
export function accountServiceLogoId(info: Pick<PoolAccountDescriptor, "provider" | "routerAccount">): string {
  if (info.routerAccount) {
    const logo = routerAccountLogoId(info.routerAccount.type);
    if (logo) return logo;
  }
  if (info.provider.toLowerCase() === "google-antigravity") return "google";
  return info.provider;
}

/** Clean human-readable upstream service label (`Claude`, `ChatGPT`, `Antigravity`, `OpenAI`, ...). */
export function accountServiceLabel(info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider" | "routerAccount">): string {
  if (info.routerAccount) {
    const family = routerAccountFamilyLabel(info.routerAccount.type);
    if (family) return family;
  }
  if (info.provider.toLowerCase() === "google-antigravity") return "Antigravity";
  return providerDisplayName(info.canonicalProvider ?? info.provider);
}

/**
 * Concise tag shown on every flat account row:
 * - Synced virtual account: `<Service> · via <Router>` (plus optional plan tier)
 * - Direct account: `<Service> · Direct` (plus optional plan tier)
 * - Keyless / local endpoint: `<Service> · Local`
 * - Machine sign-in: `<Plan> · <Computer>` or `Antigravity · <Computer>`
 *
 * Guarantees zero internal IDs (`via:cliproxy:a1`, raw UUIDs) ever appear.
 */
export function accountRowTag(
  info: PoolAccountDescriptor,
  opts: { routerLabel?: string; usagePlan?: string; machineComputer?: string } = {},
): string {
  const service = accountServiceLabel(info);
  if (info.machineSignIn) {
    const parts = [
      info.machineSignIn.plan ?? opts.usagePlan ?? service,
      opts.machineComputer || info.machineSignIn.computer,
    ].filter((part): part is string => Boolean(part));
    return parts.join(" · ");
  }
  const viaLabel = info.via?.label ?? opts.routerLabel ?? (info.routerAccount ? providerDisplayName(info.provider) : undefined);
  const plan =
    info.account?.planLabel ??
    (info.routerAccount ? routerPlanName(info.routerAccount.type, info.routerAccount.plan ?? opts.usagePlan) : undefined);

  if (viaLabel && isViaAccount(info)) {
    return [service, `via ${viaLabel}`, plan].filter((part): part is string => Boolean(part)).join(" · ");
  }
  const transport = info.keyless ? "Local" : "Direct";
  return [service, transport, plan].filter((part): part is string => Boolean(part)).join(" · ");
}

/**
 * Order accounts for the active pool in ONE flat list (direct and `via` freely interleaved).
 *
 * - Default Pool: respects `pool.accountOrder`, then appends any newly connected accounts
 *   not yet in `accountOrder` using the legacy `(providerOrder, accountOrder)` fallback.
 * - Custom pool: includes ONLY accounts referenced in `pool.accountOrder`, in that exact order.
 */
export function orderAccountsForPool<T extends Pick<PoolAccountDescriptor, "id" | "provider">>(
  accounts: readonly T[],
  pool: Pick<AccountPool, "isDefault" | "accountOrder"> | null | undefined,
  fallbackProviderOrder: readonly string[] = [],
  fallbackAccountOrder: Readonly<Record<string, readonly string[]>> = {},
): T[] {
  const byId = new Map(accounts.map((row) => [row.id, row]));
  const explicitOrder = pool?.accountOrder ?? [];

  if (pool && !pool.isDefault) {
    const out: T[] = [];
    const seen = new Set<string>();
    for (const id of explicitOrder) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        seen.add(id);
        out.push(found);
      }
    }
    return out;
  }

  // Default Pool: explicit flat order first, then remaining accounts by fallback rank.
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of explicitOrder) {
    if (seen.has(id)) continue;
    const found = byId.get(id);
    if (found) {
      seen.add(id);
      ordered.push(found);
    }
  }

  const remaining = accounts.filter((row) => !seen.has(row.id));
  if (remaining.length > 0) {
    const providerRank = new Map(fallbackProviderOrder.map((id, i) => [id, i]));
    const firstSeen = new Map<string, number>();
    remaining.forEach((row, i) => {
      if (!firstSeen.has(row.provider)) firstSeen.set(row.provider, i);
    });
    const rankProvider = (row: T) =>
      providerRank.get(row.provider) ?? fallbackProviderOrder.length + (firstSeen.get(row.provider) ?? 0);
    const rankAccount = (row: T) => {
      const order = fallbackAccountOrder[row.provider];
      if (!order) return Number.MAX_SAFE_INTEGER;
      const idx = order.indexOf(row.id);
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    remaining.sort((a, b) => {
      const byProvider = rankProvider(a) - rankProvider(b);
      return byProvider !== 0 ? byProvider : rankAccount(a) - rankAccount(b);
    });
    ordered.push(...remaining);
  }

  return ordered;
}

/** Pure flat array move without any provider or router group snapping. */
export function reorderFlatIds(ids: readonly string[], fromIndex: number, toIndex: number): string[] | null {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= ids.length || toIndex >= ids.length) {
    return null;
  }
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return null;
  next.splice(toIndex, 0, moved);
  return next;
}

/** Derive legacy `providerOrder` + per-provider `accountOrder` from a flat list (fallback when `pools.update` is absent). */
export function deriveLegacyOrderFromFlat(
  orderedRows: ReadonlyArray<{ id: string; provider: string }>,
): { providerOrder: string[]; accountOrder: Record<string, string[]> } {
  const providerOrder: string[] = [];
  const accountOrder: Record<string, string[]> = {};
  for (const row of orderedRows) {
    if (!providerOrder.includes(row.provider)) {
      providerOrder.push(row.provider);
    }
    const bucket = (accountOrder[row.provider] ??= []);
    bucket.push(row.id);
  }
  return { providerOrder, accountOrder };
}

export type AccountFilterChip = {
  id: string;
  label: string;
  count: number;
};

/**
 * Lightweight filter chips (`All`, service chips, and `CLIProxyAPI` when synced
 * router accounts exist). Shown only when a pool has many accounts.
 */
export function buildAccountFilterChips(accounts: readonly PoolAccountDescriptor[]): AccountFilterChip[] {
  const chips: AccountFilterChip[] = [{ id: "all", label: "All", count: accounts.length }];
  const serviceCounts = new Map<string, { label: string; count: number }>();
  let viaCount = 0;

  for (const account of accounts) {
    const key = accountServiceKey(account);
    const label = accountServiceLabel(account);
    const existing = serviceCounts.get(key);
    if (existing) existing.count += 1;
    else serviceCounts.set(key, { label, count: 1 });
    if (isViaAccount(account)) viaCount += 1;
  }

  for (const [key, entry] of serviceCounts.entries()) {
    chips.push({ id: `service:${key}`, label: entry.label, count: entry.count });
  }
  if (viaCount > 0) {
    chips.push({ id: "via:cliproxy", label: "CLIProxyAPI", count: viaCount });
  }
  return chips;
}

/** Filter accounts for display without mutating their underlying flat priority order. */
export function filterPoolAccounts<T extends PoolAccountDescriptor>(accounts: readonly T[], filterId: string): T[] {
  if (!filterId || filterId === "all") return [...accounts];
  if (filterId === "via:cliproxy") {
    return accounts.filter((account) => isViaAccount(account));
  }
  if (filterId.startsWith("service:")) {
    const key = filterId.slice("service:".length);
    return accounts.filter((account) => accountServiceKey(account) === key);
  }
  return [...accounts];
}

/** Default name for the next user-created pool ("Pool #2", "Pool #3", ...). */
export function nextDefaultPoolName(existingPools: readonly Pick<AccountPool, "name">[]): string {
  const existing = new Set(existingPools.map((pool) => pool.name.trim().toLowerCase()));
  let n = Math.max(2, existingPools.length + 1);
  while (existing.has(`pool #${n}`)) n += 1;
  return `Pool #${n}`;
}

/** Concise human summary of a pool's routing strategy. */
export function summarizePoolStrategy(
  strategy: AccountPoolStrategy,
  profiles: readonly Pick<RoutingProfile, "id" | "label">[] = [],
): string {
  if (strategy.kind === "auto") return "Auto";
  if (strategy.kind === "profile") {
    const match = profiles.find((p) => p.id === strategy.profileId);
    return match ? match.label : strategy.profileId;
  }
  return "Follow default routing";
}

/** Short location label for a router card ("Local" for loopback addresses, else hostname). */
export function routerLocationLabel(baseUrl: string | undefined): string {
  if (!baseUrl) return "No address";
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return "Local";
    }
    return parsed.host;
  } catch {
    return baseUrl;
  }
}
