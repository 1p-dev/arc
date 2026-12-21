/**
 * The usage Arc holds for provider accounts, for the agent tools, as each
 * account's view (`account-usage-view.ts`).
 *
 * The tools never wait on a read. They show what the usage coordinator holds
 * now (`peekProviderUsageSummary`), and an account with no reading yet says so.
 * A read that is due runs after the tool has answered, through the
 * coordinator, never `force`, so its floors, backoff, single flight and
 * per-provider concurrency hold and accounts read in parallel where those
 * allow. A cold read compiles provider plugins synchronously and blocks the
 * event loop (`gateway/server-methods/usage.ts` skips its first call for that
 * reason), and plugins are cached per provider, so a tool's refresh reads only
 * providers a finished load has already covered (the header's usage panel,
 * session_status, a cooldown check). A tool never compiles a provider cold;
 * an account of a cold provider says it is not read yet. Cooldowns come from
 * the auth store (or every agent's auth store in per-agent mode), loaded
 * read-only and without external CLI sync.
 */

import path from "node:path";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { isMeteredVirtualAccountCredential } from "../../infra/provider-usage.auth.js";
import {
  loadProviderUsageSummary,
  peekProviderUsageSummary,
  resolveUsageProviderId,
} from "../../infra/provider-usage.js";
import type { ProviderUsageSnapshot, UsageProviderId } from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveLatestAccountHold } from "../auth-profiles/latest-hold.js";
import { listAgentDirs } from "../auth-profiles/onboard-status.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { isAuthSingleStore } from "../auth-profiles/symlinks.js";
import { normalizeProviderId } from "../provider-id.js";
import { type AccountCooldown, type AccountUsageView, accountUsageView } from "./account-usage-view.js";

const log = createSubsystemLogger("agents/tools/account-usage");

/** The same bound session_status gives its usage line. */
const USAGE_READ_TIMEOUT_MS = 3500;

/**
 * Cooldown display reads only `usageStats` from disk: read-only, no external
 * CLI sync, and no OS keychain prompt can fire.
 */
const COOLDOWN_STORE_READ_OPTIONS = {
  readOnly: true,
  allowKeychainPrompt: false,
  mode: "canonical-no-external-sync",
} as const;

export type AccountUsageEntry = ({ reported: true } & AccountUsageView) | { reported: false; reason: string };

export type AccountUsageLookup = (account: { id?: unknown; provider?: unknown }) => AccountUsageEntry;

function resolveCooldownAgentDirs(): Array<string | undefined> {
  if (isAuthSingleStore()) {
    return [undefined];
  }
  const seen = new Set<string>();
  const dirs: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) {
      return;
    }
    const key = path.resolve(trimmed);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    dirs.push(trimmed);
  };
  add(resolvePlayerOneCodingAgentDir());
  for (const dir of listAgentDirs(resolvePlayerOneStateDir())) {
    add(dir);
  }
  return dirs;
}

type VirtualAccountMeterMeta = {
  upstreamProvider: string;
  adapterId: string;
  connectionProviderId: string;
};

type StoreUsageMeta = {
  cooldowns: Map<string, AccountCooldown>;
  virtualProfiles: Map<string, VirtualAccountMeterMeta>;
  machineProfileIds: Set<string>;
};

function readStoreUsageMeta(now: number): StoreUsageMeta {
  const cooldowns = new Map<string, AccountCooldown>();
  const virtualProfiles = new Map<string, VirtualAccountMeterMeta>();
  const machineProfileIds = new Set<string>();
  for (const agentDir of resolveCooldownAgentDirs()) {
    try {
      const store = loadAuthProfileStoreForRuntime(agentDir, COOLDOWN_STORE_READ_OPTIONS);
      for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
        const hold = resolveLatestAccountHold(stats, now);
        if (hold) {
          const existing = cooldowns.get(profileId);
          if (!existing || hold.until > existing.until) {
            cooldowns.set(profileId, { until: hold.until, reason: hold.reason });
          }
        }
      }
      for (const [profileId, cred] of Object.entries(store.profiles ?? {})) {
        if (!cred) {
          continue;
        }
        if (cred.type === "machine") {
          machineProfileIds.add(profileId);
          continue;
        }
        if (!virtualProfiles.has(profileId) && isMeteredVirtualAccountCredential(cred)) {
          const upstreamProvider = normalizeProviderId(cred.provider) || cred.provider;
          const adapterId = normalizeProviderId(cred.via.adapter) || cred.via.adapter;
          const parentProvider = store.profiles[cred.via.connectionProfileId]?.provider?.trim();
          const connectionProviderId = (parentProvider ? normalizeProviderId(parentProvider) : undefined) || adapterId;
          virtualProfiles.set(profileId, { upstreamProvider, adapterId, connectionProviderId });
        }
      }
    } catch {
      // No cooldown shown for an unreadable store rather than a failed tool.
    }
  }
  return { cooldowns, virtualProfiles, machineProfileIds };
}

function findUnscopedSnapshot(
  snapshots: ProviderUsageSnapshot[],
  usageProvider: UsageProviderId,
): ProviderUsageSnapshot | undefined {
  // A credential with no auth profile (an env key) has one provider-wide snapshot at most.
  const unscoped = snapshots.filter((snapshot) => snapshot.provider === usageProvider && !snapshot.profileId);
  return unscoped.length === 1 ? unscoped[0] : undefined;
}

/** Refresh what is due after the tool has answered; a failure only costs the next answer its freshness. */
function refreshLater(providers: UsageProviderId[]): void {
  setTimeout(() => {
    loadProviderUsageSummary({ timeoutMs: USAGE_READ_TIMEOUT_MS, providers }).catch((error: unknown) => {
      log.warn(`evt=account_usage_refresh_failed error=${error instanceof Error ? error.name : "unknown"}`);
    });
  }, 0);
}

/**
 * The usage held now, without waiting, and a lookup from an account row
 * (`id`, `provider`) to its entry. `refresh` names the providers whose due
 * reads may start after the answer ("all": every provider), of which only
 * the warm ones are read.
 */
export function readAccountUsage(opts: { refresh: string[] | "all"; now?: number }): AccountUsageLookup {
  const now = opts.now ?? Date.now();
  let held: { warmProviders: UsageProviderId[]; providers: ProviderUsageSnapshot[] } = {
    warmProviders: [],
    providers: [],
  };
  try {
    held = peekProviderUsageSummary(now);
  } catch {
    // Nothing held is shown as not read yet.
  }
  const warm = new Set(held.warmProviders);
  const { cooldowns, virtualProfiles, machineProfileIds } = readStoreUsageMeta(now);
  const warmVirtualUpstreams = new Set<string>();
  for (const meta of virtualProfiles.values()) {
    if (warm.has(meta.upstreamProvider) || warm.has(meta.adapterId) || warm.has(meta.connectionProviderId)) {
      warmVirtualUpstreams.add(meta.upstreamProvider);
    }
  }
  const wanted: UsageProviderId[] =
    opts.refresh === "all"
      ? [...held.warmProviders, ...warmVirtualUpstreams]
      : opts.refresh
          .map((provider) => {
            const builtIn = resolveUsageProviderId(provider);
            if (builtIn) {
              return builtIn;
            }
            const normalized = normalizeProviderId(provider);
            if (normalized && (warm.has(normalized) || warmVirtualUpstreams.has(normalized))) {
              return normalized;
            }
            return undefined;
          })
          .filter((id): id is UsageProviderId => id !== undefined);
  const due = [...new Set(wanted)].filter((provider) => warm.has(provider) || warmVirtualUpstreams.has(provider));
  if (due.length > 0) {
    refreshLater(due);
  }
  return (account) => {
    const provider = typeof account.provider === "string" ? account.provider : undefined;
    const profileId = typeof account.id === "string" ? account.id : undefined;
    const isMachineSignIn = Boolean(profileId && machineProfileIds.has(profileId));
    const exactSnapshot =
      profileId && !isMachineSignIn ? held.providers.find((snapshot) => snapshot.profileId === profileId) : undefined;
    if (exactSnapshot) {
      const key = exactSnapshot.profileId ?? profileId;
      return {
        reported: true,
        ...accountUsageView(exactSnapshot, { now, cooldown: key ? cooldowns.get(key) : undefined }),
      };
    }
    const usageProvider = resolveUsageProviderId(provider);
    const virtual = profileId && !isMachineSignIn ? virtualProfiles.get(profileId) : undefined;
    if (!usageProvider && !virtual) {
      return { reported: false, reason: `Arc reads no usage meter for ${provider ?? "this"} accounts.` };
    }
    const unscopedSnapshot = usageProvider ? findUnscopedSnapshot(held.providers, usageProvider) : undefined;
    if (unscopedSnapshot) {
      const key = unscopedSnapshot.profileId ?? profileId;
      return {
        reported: true,
        ...accountUsageView(unscopedSnapshot, { now, cooldown: key ? cooldowns.get(key) : undefined }),
      };
    }
    const isWarm =
      (usageProvider ? warm.has(usageProvider) : false) ||
      (virtual
        ? warm.has(virtual.upstreamProvider) || warm.has(virtual.adapterId) || warm.has(virtual.connectionProviderId)
        : false);
    return {
      reported: false,
      reason: isWarm
        ? "Not read yet: Arc holds no reading for this account and reads it when its turn is due. Ask again in a minute."
        : "Not read yet: Arc has not read this provider's usage since the gateway started, and reads it once the header's usage panel or session_status first does.",
    };
  };
}
