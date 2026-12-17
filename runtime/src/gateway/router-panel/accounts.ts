/**
 * The accounts behind a router, as its window on Accounts and a trusted agent's providers tool read them (router plan
 * v2, B-6 part 2).
 *
 * Read from core's upstream cache (`getRouterUpstreams`, filled by discovery from B-2's management read), never by a
 * management call of its own: a new reader of the management key would need B-2's single-flight read and shared hold.
 * Each account is the cache's own shape (`ref` is CLIProxyAPI's `auth_index`, `label` an email or "... key N"), plus
 * the turns and tokens it served over the usage event window, joined on the `router_auth_index` B-5c records.
 *
 * Labels are the owner's own account emails: they go to the operator (`routers.panel.status`) and to trusted agents
 * (the providers tool), never to a read-only client or a sandboxed agent.
 */

import { snapshotAccountNameState } from "../../agents/auth-profiles/adapter-naming.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { resolveCuratedMakerRow } from "../../agents/providers/discovered-model-metadata.js";
import type {
  RouterDerivedAccount,
  RouterManagementView,
  RouterUpstream,
  RouterUpstreamAccount,
} from "../../agents/providers/router-provider.types.js";
import {
  getAdapterSnapshots,
  getAdapterSyncRefusals,
  virtualAccountProfileId,
  type AdapterSyncRefusalRecord,
  type VirtualAccountSnapshot,
} from "../../agents/providers/virtual-account-adapter.js";
import { USAGE_EVENT_RETENTION_DAYS } from "../usage-db/schema.js";
import { readRouterAccountUsage, type RouterAccountUsage } from "../usage-db/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RouterAccountView = RouterUpstreamAccount & {
  /** Billed turns and tokens this account served over the last `usageDays` days; absent when none. */
  usage?: RouterAccountUsage;
  /**
   * The Arc account derived from it (`cliproxy:a1`, full-integration S3), when it has one. Absent: the account is
   * "not named yet" (no prefix in the router), so only the router's pool reaches it.
   */
  profileId?: string;
  /**
   * Without an Arc account: `unnamed` when Arc can name it ("Name accounts", A-1201-12), `unknown` when the router
   * lists no plain models for it, so nothing tells whether it already has a name and Arc leaves it alone.
   */
  nameState?: "unnamed" | "unknown";
  /**
   * True when adapter sync refused this router account (`hand-made-profile`) because a direct sign-in holds its
   * profile id; the router's own login sits unused.
   */
  heldByDirectSignIn?: true;
};

export type RouterUpstreamAccountsView = Omit<RouterUpstream, "accounts" | "models"> & {
  accounts: RouterAccountView[];
  /**
   * How many of the router's model ids this service serves that are current rows of Arc's catalogue. An id the
   * catalogue retired, or has never listed, is left out of the count.
   */
  modelCount: number;
};

export type RouterAccountsView = {
  /** The window the usage figures cover, in days (the usage event retention). */
  usageDays: number;
  upstreams: RouterUpstreamAccountsView[];
};

export type RouterAccountsDeps = {
  getUpstreams?: (provider: string) => readonly RouterUpstream[] | undefined;
  getDerived?: (provider: string) => readonly RouterDerivedAccount[];
  getView?: (provider: string) => RouterManagementView | undefined;
  getSnapshots?: (provider: string) => readonly VirtualAccountSnapshot[] | undefined;
  getRefusals?: (provider: string) => readonly AdapterSyncRefusalRecord[] | undefined;
  readUsage?: typeof readRouterAccountUsage;
  now?: () => number;
};

/** Whether a router id names a current row of Arc's catalogue, read on the service's own id and then its company. */
function isCataloguedRouterModel(upstream: Pick<RouterUpstream, "id" | "company">, modelId: string): boolean {
  return [upstream.id, upstream.company].some(
    (provider) => typeof provider === "string" && resolveCuratedMakerRow(provider, modelId) !== undefined,
  );
}

/** Build `RouterUpstream[]` from stored virtual accounts and the latest adapter snapshot cache. */
export function buildVirtualAccountUpstreams(
  provider: string,
  snapshots?: readonly VirtualAccountSnapshot[],
): RouterUpstream[] | undefined {
  const key = provider.trim().toLowerCase();
  if (!key) {
    return undefined;
  }
  const byProvider = new Map<string, RouterUpstream>();
  const seenRefs = new Set<string>();
  const addEntry = (entry: {
    provider: string;
    kind: "subscription" | "api" | "included" | "unknown";
    ref: string;
    label: string;
    plan?: string;
    status: "active" | "disabled" | "needs-sign-in" | "blocked" | "error";
    models: string[];
  }) => {
    if (seenRefs.has(entry.ref)) {
      return;
    }
    seenRefs.add(entry.ref);
    const id = entry.provider.trim().toLowerCase();
    const existing = byProvider.get(id);
    if (existing) {
      existing.accounts.push({ ref: entry.ref, label: entry.label, status: entry.status });
      for (const m of entry.models) {
        if (!existing.models.includes(m)) {
          existing.models.push(m);
        }
      }
      return;
    }
    byProvider.set(id, {
      id,
      company: id,
      kind: entry.kind,
      label: entry.plan ?? id,
      ...(entry.plan ? { plan: entry.plan } : {}),
      source: "management",
      accounts: [{ ref: entry.ref, label: entry.label, status: entry.status }],
      models: [...entry.models],
    });
  };

  for (const snap of snapshots ?? getAdapterSnapshots(provider) ?? []) {
    const status =
      snap.display?.status === "disabled_upstream"
        ? "disabled"
        : snap.display?.status === "sign_in_failed"
          ? "needs-sign-in"
          : "active";
    addEntry({
      provider: snap.provider,
      kind: snap.accountKind,
      ref: snap.ref,
      label: snap.display?.email || snap.prefix || snap.ref,
      plan: snap.display?.plan,
      status,
      models: snap.servedModels,
    });
  }

  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    for (const credential of Object.values(store.profiles ?? {})) {
      if (!isVirtualAccountCredential(credential)) {
        continue;
      }
      if (
        credential.via.adapter.trim().toLowerCase() !== key &&
        !credential.via.connectionProfileId.toLowerCase().startsWith(`${key}:`)
      ) {
        continue;
      }
      const status =
        credential.display?.status === "disabled_upstream"
          ? "disabled"
          : credential.display?.status === "sign_in_failed"
            ? "needs-sign-in"
            : "active";
      addEntry({
        provider: credential.provider,
        kind: credential.accountKind,
        ref: credential.via.ref,
        label: credential.metadata?.displayName?.trim() || credential.display?.email || credential.via.prefix,
        plan: credential.display?.plan,
        status,
        models: credential.servedModels,
      });
    }
  } catch {
    // Best-effort store read.
  }

  const out = [...byProvider.values()];
  return out.length > 0 ? out : undefined;
}

/**
 * The accounts behind `provider`'s router, by service. Undefined when no virtual accounts or adapter
 * snapshots exist yet. Usage that can't be read leaves the accounts without figures rather than hiding them.
 */
export function readRouterAccounts(provider: string, deps: RouterAccountsDeps = {}): RouterAccountsView | undefined {
  const snapshots = (deps.getSnapshots ?? getAdapterSnapshots)(provider);
  const upstreams = deps.getUpstreams ? deps.getUpstreams(provider) : buildVirtualAccountUpstreams(provider, snapshots);
  if (!upstreams || upstreams.length === 0) {
    return undefined;
  }
  const now = (deps.now ?? Date.now)();
  const refs = upstreams.flatMap((upstream) => upstream.accounts.map((account) => account.ref));
  let usage = new Map<string, RouterAccountUsage>();
  try {
    usage = (deps.readUsage ?? readRouterAccountUsage)({
      provider,
      refs,
      sinceMs: now - USAGE_EVENT_RETENTION_DAYS * DAY_MS,
    });
  } catch {
    // Accounting is best-effort: the accounts still show, without figures.
  }
  const derivedByRef = new Map<string, string>();
  try {
    if (deps.getDerived) {
      for (const account of deps.getDerived(provider)) {
        derivedByRef.set(account.ref, account.profileId);
      }
    } else {
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const normalizedProvider = provider.trim().toLowerCase();
      for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
        if (
          isVirtualAccountCredential(credential) &&
          (credential.via.adapter.trim().toLowerCase() === normalizedProvider ||
            credential.via.connectionProfileId.toLowerCase().startsWith(`${normalizedProvider}:`))
        ) {
          derivedByRef.set(credential.via.ref, profileId);
        }
      }
    }
  } catch {
    // Without the list, no account reads as named: the panel shows every one as not named yet.
  }
  const nameStates = new Map<string, "named" | "unnamed" | "unknown">();
  const snapshotByRef = new Map<string, VirtualAccountSnapshot>();
  for (const snap of snapshots ?? []) {
    snapshotByRef.set(snap.ref, snap);
    nameStates.set(snap.ref, snapshotAccountNameState(snap));
  }
  const refusals = (deps.getRefusals ?? getAdapterSyncRefusals)(provider) ?? [];
  const heldRefs = new Set<string>();
  const heldProfileIds = new Set<string>();
  for (const refusal of refusals) {
    if (refusal.reason !== "hand-made-profile") {
      continue;
    }
    if (refusal.ref) {
      heldRefs.add(refusal.ref);
    }
    heldProfileIds.add(refusal.profileId);
  }
  for (const account of deps.getView?.(provider)?.accounts ?? []) {
    if (!nameStates.has(account.ref)) {
      nameStates.set(
        account.ref,
        account.prefix
          ? "named"
          : account.models.length === 0 || account.models.some((m) => m.id.includes("/"))
            ? "unknown"
            : "unnamed",
      );
    }
  }
  return {
    usageDays: USAGE_EVENT_RETENTION_DAYS,
    upstreams: upstreams.map(({ accounts, models, ...upstream }) => ({
      ...upstream,
      modelCount: models.filter((modelId) => isCataloguedRouterModel(upstream, modelId)).length,
      accounts: accounts.map((account) => {
        const served = usage.get(account.ref);
        const profileId = derivedByRef.get(account.ref);
        const snap = snapshotByRef.get(account.ref);
        const expectedProfileId = snap?.prefix
          ? virtualAccountProfileId(snap.provider, provider, snap.prefix)
          : undefined;
        const heldByDirectSignIn =
          !profileId &&
          (heldRefs.has(account.ref) || (expectedProfileId !== undefined && heldProfileIds.has(expectedProfileId)))
            ? (true as const)
            : undefined;
        const state = profileId || heldByDirectSignIn ? undefined : nameStates.get(account.ref);
        const nameState = state === "unnamed" ? "unnamed" : state ? "unknown" : undefined;
        return {
          ...account,
          ...(served ? { usage: served } : {}),
          ...(profileId ? { profileId } : {}),
          ...(nameState ? { nameState } : {}),
          ...(heldByDirectSignIn ? { heldByDirectSignIn } : {}),
        };
      }),
    })),
  };
}
