import type { AccountPool, AccountPoolPlacement, AccountPoolStrategy } from "@/gateway/accountPools";
import { isCliProxyRouterProviderId } from "@/gateway/routerPanelApi";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { POOL_NATIVE_HARNESS_ID } from "@/lib/pool-harness-ids";
import { providerDisplayName } from "@/lib/provider-display";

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
  account?: { email?: string; planLabel?: string; fetchedAt?: number };
  routerType?: "cliproxy";
  via?: VirtualAccountVia;
  machineSignIn?: { nodeId: string; status: string; plan?: string; planAt?: number; computer?: string };
  baseUrl?: string;
  keyless?: true;
  endpointLocation?: string;
};

const INTERNAL_VIA_TOKEN_RE = /(?:^|[\s:(·-]+)(?:[a-z0-9_-]+:)?via:[a-z0-9_-]+(?::[a-z0-9_-]+)+\)?/gi;
const TRAILING_VIA_LABEL_RE = /\s*(?:[·|•\-–—]\s*|\(\s*)via\s+[^·|•()]+?\)?\s*$/i;

/**
 * Clean an account display label for small header tile faces:
 * - strips raw internal `via:<adapter>:<prefix>` / `<provider>:via:<adapter>:<prefix>` ids
 * - strips trailing `· via CLIProxyAPI` / `(via CLIProxyAPI)` clutter so tile faces stay crisp
 * Returns undefined when nothing human-readable remains.
 */
export function sanitizeTileAccountLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(INTERNAL_VIA_TOKEN_RE, " ").trim();
  cleaned = cleaned.replace(TRAILING_VIA_LABEL_RE, "").trim();
  cleaned = cleaned.replace(/^via\s+[^·|•]+$/i, "").trim();
  cleaned = cleaned.replace(/\s{2,}/g, " ").replace(/^[·|•\-–—:\s]+|[·|•\-–—:\s]+$/g, "").trim();
  return cleaned || undefined;
}

/**
 * Strip any raw internal `via:<adapter>:<prefix>` id tokens from a human-facing label
 * without removing legitimate words. Returns undefined when nothing remains.
 */
export function stripInternalViaIds(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(INTERNAL_VIA_TOKEN_RE, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[·|•\-–—:\s]+|[·|•\-–—:\s]+$/g, "")
    .trim();
  return cleaned || undefined;
}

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

/** True when an account routes through a VirtualAccountAdapter (`via`). */
export function isViaAccount(info: Pick<PoolAccountDescriptor, "via">): boolean {
  return Boolean(info.via);
}

/** True for a router's own connection entry (`cliproxy:default`), shown in the Routers block at the top. */
export function isRouterConnectionRow(
  info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider" | "routerType" | "via">,
): boolean {
  if (isViaAccount(info)) return false;
  return info.routerType === "cliproxy" || isCliProxyRouterProviderId(info.canonicalProvider ?? info.provider);
}

/** Upstream service key for filtering and logo lookup (`anthropic`, `openai-codex`, `google-antigravity`, ...). */
export function accountServiceKey(info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider">): string {
  return (info.canonicalProvider ?? info.provider).toLowerCase();
}

/** Logo key for ProviderLogo. Always shows the upstream service brand, never the router's logo on synced accounts. */
export function accountServiceLogoId(info: Pick<PoolAccountDescriptor, "provider">): string {
  if (info.provider.toLowerCase() === "google-antigravity") return "google";
  return info.provider;
}

/** Clean human-readable upstream service label (`Claude`, `ChatGPT`, `Antigravity`, `OpenAI`, ...). */
export function accountServiceLabel(info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider">): string {
  if (info.provider.toLowerCase() === "google-antigravity") return "Antigravity";
  return providerDisplayName(info.canonicalProvider ?? info.provider);
}

const CODEX_PLAN_CODE_LABELS: Readonly<Record<string, string>> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

const CLAUDE_PLAN_CODE_LABELS: Readonly<Record<string, string>> = {
  free: "Claude Free",
  pro: "Claude Pro",
  max: "Claude Max",
  "max 5x": "Claude Max 5x",
  max_5x: "Claude Max 5x",
  "max 20x": "Claude Max 20x",
  max_20x: "Claude Max 20x",
  team: "Claude Team",
  enterprise: "Claude Enterprise",
};

const ANTIGRAVITY_PLAN_CODE_LABELS: Readonly<Record<string, string>> = {
  free: "Free",
  pro: "Pro",
  ultra: "Ultra",
  "ultra-lite": "Ultra Lite",
};

/** The credit balance ChatGPT's usage reading puts after the plan's code, or sends alone. */
const CODEX_CREDIT_BALANCE_RE = /(?:^|\s+)\(?(\$-?[0-9.,]+)\)?$/u;

function isCodexService(info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider">): boolean {
  const key = accountServiceKey(info);
  return key === "openai-codex" || key === "codex";
}

/** A plan without the credit balance ChatGPT sends with it; undefined when the balance was all there was. */
export function planWithoutCreditBalance(
  info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider">,
  plan: string | undefined,
): string | undefined {
  return (isCodexService(info) ? plan?.trim().replace(CODEX_CREDIT_BALANCE_RE, "") : plan) || undefined;
}

/** A code with no name of its own, in words: "pro_lite" reads "Pro Lite", as the runtime stores it. */
function planCodeInWords(code: string): string {
  return code
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

/** A plan's own name, from the label Arc stored or the code a usage reading sends; a credit balance is no part of it. */
export function formatPoolPlanLabel(
  info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider">,
  rawPlan: string | undefined,
): string | undefined {
  const cleaned = stripInternalViaIds(rawPlan);
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  const key = accountServiceKey(info);
  if (isCodexService(info)) {
    const plan = planWithoutCreditBalance(info, cleaned);
    if (!plan) return undefined;
    // The service's own name is no plan code.
    if (/^(chatgpt|codex|openai)\b/i.test(plan) || !/^[a-z][a-z0-9_-]{0,23}$/i.test(plan)) return plan;
    return `ChatGPT ${CODEX_PLAN_CODE_LABELS[plan.toLowerCase()] ?? planCodeInWords(plan)}`;
  }
  if (key === "anthropic" || key === "claude") {
    if (lower.startsWith("claude ")) return cleaned;
    return CLAUDE_PLAN_CODE_LABELS[lower] ?? cleaned;
  }
  if (key === "google-antigravity" || key === "antigravity") {
    return ANTIGRAVITY_PLAN_CODE_LABELS[lower] ?? cleaned;
  }
  return cleaned;
}

/**
 * The plan an account is shown with: its stored one, or a usage reading's when that is newer or the only one. A credit
 * balance sent with the plan ("$4.20") is the account's and no part of the plan's name: it comes apart, and only the
 * account's window shows it, as Credits.
 */
export function accountPlan(
  info: Pick<PoolAccountDescriptor, "provider" | "canonicalProvider" | "account">,
  reading: { usagePlan?: string; usagePlanObservedAt?: number },
): { name?: string; creditBalance?: string } {
  const storedPlan = info.account?.planLabel;
  const stored = formatPoolPlanLabel(info, storedPlan);
  const live = formatPoolPlanLabel(info, reading.usagePlan);
  const isNewer = (reading.usagePlanObservedAt ?? 0) > (info.account?.fetchedAt ?? 0);
  const shownPlan = reading.usagePlan && (!storedPlan || isNewer) ? reading.usagePlan : storedPlan;
  return {
    name: live && (!stored || isNewer) ? live : stored,
    creditBalance: isCodexService(info) ? CODEX_CREDIT_BALANCE_RE.exec(shownPlan?.trim() ?? "")?.[1] : undefined,
  };
}

function formatPlanLastReadShort(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Short location label for a keyless endpoint from `onboard.status`'s `endpointLocation` field:
 * - `"this machine"` -> `"Local"`
 * - a host name alone (no scheme, path, query, fragment, userinfo, port or spaces) -> that host name
 * - absent or malformed -> `undefined` (no word)
 */
export function endpointLocationLabel(location: string | undefined): string | undefined {
  if (typeof location !== "string") return undefined;
  const trimmed = location.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === "this machine") return "Local";
  if (/[\s/@?#]/.test(trimmed)) return undefined;
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) return undefined;
  return trimmed;
}

/**
 * Concise tag shown on every flat account row:
 * - Synced virtual account: `<Service> · via <Router>` (plus optional plan tier)
 * - Direct account: `<Service> · Direct` (plus optional plan tier)
 * - Keyless endpoint: `<Service> · Local` (on this machine), `<Service> · <host>` (elsewhere),
 *   or `<Service>` when no address is known or host Google Cloud credentials are used
 * - Machine sign-in: `<Plan> [(last read <time>)] · <Computer>` or `Antigravity · <Computer>`
 *
 * Guarantees zero internal IDs (`via:cliproxy:a1`, raw UUIDs) ever appear.
 */
export function accountRowTag(
  info: PoolAccountDescriptor,
  opts: { routerLabel?: string; usagePlan?: string; usagePlanObservedAt?: number; machineComputer?: string } = {},
): string {
  const service = accountServiceLabel(info);
  if (info.machineSignIn) {
    const rawPlan = info.machineSignIn.plan ?? opts.usagePlan;
    const planAt = info.machineSignIn.planAt ?? opts.usagePlanObservedAt;
    const readAt = rawPlan ? formatPlanLastReadShort(planAt) : undefined;
    const planText = rawPlan ? (readAt ? `${rawPlan} (last read ${readAt})` : rawPlan) : service;
    const parts = [
      planText,
      opts.machineComputer || info.machineSignIn.computer,
    ].filter((part): part is string => Boolean(part));
    return parts.join(" · ");
  }
  const viaLabel = info.via?.label ?? opts.routerLabel;
  const { name } = accountPlan(info, opts);
  const plan = name?.toLowerCase() === service.toLowerCase() ? undefined : name;

  if (viaLabel && isViaAccount(info)) {
    return [service, `via ${viaLabel}`, plan].filter((part): part is string => Boolean(part)).join(" · ");
  }
  const transport = info.keyless ? endpointLocationLabel(info.endpointLocation) : "Direct";
  return [service, transport, plan].filter((part): part is string => Boolean(part)).join(" · ");
}

function normalizeAccountLine(value: string): string {
  return value.replace(/\s+/g, "").toLowerCase();
}

/**
 * Second line under an account row's name, or `undefined` when it repeats the
 * first line (upper/lower case and spaces aside).
 */
export function accountRowSubline(name: string, tag: string): string | undefined {
  const trimmed = tag.trim();
  if (!trimmed) return undefined;
  if (normalizeAccountLine(name) === normalizeAccountLine(trimmed)) return undefined;
  return trimmed;
}

/**
 * Order accounts for the active pool in ONE flat list (direct and `via` freely interleaved).
 *
 * - Any pool, Default included: ONLY the accounts in `pool.accountOrder`, in that exact order (D-1207: Default is an
 *   ordinary pool, and an account belongs to it only when added to it).
 * - A runtime without `pools.*` (`onlyListed: false`, the page's stand-in Default): its list first, then every other
 *   account by the legacy `(providerOrder, accountOrder)` rank, as before pools existed.
 */
export function orderAccountsForPool<T extends Pick<PoolAccountDescriptor, "id" | "provider">>(
  accounts: readonly T[],
  pool: Pick<AccountPool, "isDefault" | "accountOrder"> | null | undefined,
  fallbackProviderOrder: readonly string[] = [],
  fallbackAccountOrder: Readonly<Record<string, readonly string[]>> = {},
  opts: { onlyListed?: boolean } = {},
): T[] {
  const byId = new Map(accounts.map((row) => [row.id, row]));
  const explicitOrder = pool?.accountOrder ?? [];

  if (pool && opts.onlyListed !== false) {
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

  // A runtime without pools: the stand-in's list first, then every other account by fallback rank.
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

/**
 * Place reordered visible account ids back into the slots they held in `poolOrder`,
 * leaving every hidden id (router connections, unknown/unloaded entries) at its original index.
 */
export function spliceReorderedAccountIds(
  poolOrder: readonly string[],
  reorderedVisibleIds: readonly string[],
): string[] {
  const visibleSet = new Set(reorderedVisibleIds);
  const consumed = new Set<string>();
  let cursor = 0;
  const merged: string[] = [];
  for (const id of poolOrder) {
    if (!visibleSet.has(id)) {
      merged.push(id);
      continue;
    }
    if (consumed.has(id)) continue;
    consumed.add(id);
    if (cursor < reorderedVisibleIds.length) {
      merged.push(reorderedVisibleIds[cursor++]);
    }
  }
  while (cursor < reorderedVisibleIds.length) {
    merged.push(reorderedVisibleIds[cursor++]);
  }
  return merged;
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

/** Concise human summary of a pool's account placement strategy override. */
export function summarizePoolPlacement(placement: AccountPoolPlacement | undefined): string {
  if (placement === "fill") return "Fill (use order first)";
  if (placement === "spread") return "Spread";
  if (placement === "reserve") return "Reserve";
  if (placement === "soonest-refill") return "Soonest refill first";
  return "Inherit install setting";
}

/** Human label for a pool's allowed-harness id (`"arc"` -> "Arc", built-in harnesses via `acpHarnessDisplayName`). */
export function poolHarnessLabel(harnessId: string): string {
  const normalized = harnessId.trim().toLowerCase();
  if (normalized === POOL_NATIVE_HARNESS_ID) return "Arc";
  return acpHarnessDisplayName(normalized);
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
