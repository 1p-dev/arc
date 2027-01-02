/**
 * Shared post-write acknowledgement for operator account-pool mutations.
 *
 * When a fenced install loses `routing.db` (`isRoutingStorePoolsLost()`),
 * clearing the lock without first recording every pre-loss account in
 * `accountPoolRecoveryHeldOut` (`markPoolsRecoveredAfterLoss`) would let the
 * next `reconcileAccountPoolMembership()` seed pre-loss named-pool accounts
 * into Default Pool. Every operator pool write — both `pools.*` RPCs and
 * approved `pool-assign` confirmation cards — finishes through this helper so
 * no write path can clear the lock without holding pre-loss accounts out.
 */

import { redactIdentifier } from "../../logging/redact-identifier.js";
import { isPoolMembershipCandidate, listPoolMemberCandidates } from "../auth-profiles/pool-members.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { acknowledgeOperatorPoolsWrite, isRoutingStorePoolsLost } from "./pool-fence-seen.js";
import { markPoolsRecoveredAfterLoss, prunePoolRecoveryHeldOut } from "./pool-membership.js";
import {
  type AccountPool,
  buildDefaultPoolAccountOrder,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
} from "./pools-store.js";
import { readRoutingTable } from "./store.js";

export function safeReadAuthStoreForPools(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function isMachineProfileId(store: AuthProfileStore | null, profileId: string): boolean {
  return store?.profiles?.[profileId]?.type === "machine";
}

export function filterOutMachineProfiles(accountOrder: readonly string[], store: AuthProfileStore | null): string[] {
  if (!store?.profiles) {
    return [...accountOrder];
  }
  return accountOrder.filter((id) => !isMachineProfileId(store, id));
}

/** Generate the next default pool name (`"Pool #2"`, `"Pool #3"`, ...) avoiding collisions. */
export function nextAutoPoolName(existing: readonly Pick<AccountPool, "name">[]): string {
  const taken = new Set(existing.map((pool) => pool.name.trim().toLowerCase()));
  let num = Math.max(2, existing.length + 1);
  while (taken.has(`pool #${num}`)) {
    num += 1;
  }
  return `Pool #${num}`;
}

/** Generate a unique valid slug ID for a newly created pool. */
export function generateUniquePoolId(name: string, existingIds: ReadonlySet<string>): string {
  const baseRaw = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  const base = !baseRaw || baseRaw === DEFAULT_ACCOUNT_POOL_ID ? "pool" : baseRaw;
  if (!existingIds.has(base) && base !== DEFAULT_ACCOUNT_POOL_ID) {
    return base;
  }
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function nonMachineProfileIds(store: AuthProfileStore | null): string[] {
  if (!store?.profiles) {
    return [];
  }
  return Object.keys(store.profiles).filter((id) => !isMachineProfileId(store, id));
}

function nonMachineAccountOrderByProvider(store: AuthProfileStore | null): Record<string, string[]> | undefined {
  if (!store?.order) {
    return undefined;
  }
  const out: Record<string, string[]> = {};
  for (const [provider, ids] of Object.entries(store.order)) {
    const filtered = filterOutMachineProfiles(ids, store);
    if (filtered.length > 0) {
      out[provider] = filtered;
    }
  }
  return out;
}

/** Store-derived inputs shared by `ensureDefaultPoolSeeded` and `resolveExistingPoolForOperatorEdit`. */
export function buildDefaultPoolLegacySeedParams(store: AuthProfileStore | null): {
  accountOrderByProvider?: Record<string, string[]>;
  allProfileIds: string[];
  resolveProvider: (id: string) => string | undefined;
} {
  return {
    accountOrderByProvider: nonMachineAccountOrderByProvider(store),
    allProfileIds: nonMachineProfileIds(store),
    resolveProvider: (id) => store?.profiles?.[id]?.provider,
  };
}

/** Synthesize the built-in Default Pool from the auth store and routing table without writing to SQLite. */
export function synthesizeDefaultPoolFromAuthStore(store: AuthProfileStore | null): AccountPool {
  let providerOrder: string[] = [];
  try {
    providerOrder = readRoutingTable().providerOrder ?? [];
  } catch {
    providerOrder = [];
  }
  const accountOrder = filterOutMachineProfiles(
    buildDefaultPoolAccountOrder({
      providerOrder,
      ...buildDefaultPoolLegacySeedParams(store),
    }),
    store,
  );
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  };
}

function collectExistingAccountIds(store: AuthProfileStore | null): string[] {
  const ids = new Set<string>();
  if (store?.profiles) {
    for (const id of Object.keys(store.profiles)) {
      if (isPoolMembershipCandidate(store, id)) {
        ids.add(id);
      }
    }
  }
  try {
    for (const candidate of listPoolMemberCandidates({ store: store ?? undefined })) {
      ids.add(candidate.id);
    }
  } catch {
    // Fall back to auth-store profile IDs if onboard status cannot be read.
  }
  return [...ids];
}

export function formatPoolLogId(value: string | undefined): string | undefined {
  const clean = value?.trim().replace(/[\s\r\n]+/g, "_");
  return !clean ? undefined : clean.includes("@") ? redactIdentifier(clean) : clean;
}

export function formatPoolLogOrder(order: readonly string[]): string {
  return order.length > 0 ? order.map((id) => formatPoolLogId(id) ?? "-").join(",") : "-";
}

export function finishOperatorPoolsWrite(store?: AuthProfileStore | null): void {
  if (isRoutingStorePoolsLost()) {
    const resolvedStore = store !== undefined ? store : safeReadAuthStoreForPools();
    markPoolsRecoveredAfterLoss(collectExistingAccountIds(resolvedStore));
  } else {
    prunePoolRecoveryHeldOut();
  }
  acknowledgeOperatorPoolsWrite();
}
