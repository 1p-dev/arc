/**
 * The one reader and writer of each sign-in account's "Let my agents use it" switch (A-1127-11, canon `agent-use.ts`).
 *
 * Only a sign-in carries it: an OAuth sign-in, a token from a sign-in, and a sign-in held on a computer (a
 * harness's own, canon `machine-sign-in.ts`). A key that bills per token is no subscription whose terms want a person driving it, so it has no
 * switch and agents may always use it.
 *
 * The setting lives in the store's `agentUse`, beside the operator's other intent per account (types.ts says why not on
 * the credential). An account with none takes its provider's default, as the provider's own source gives it: its
 * catalogue file, else the sign-in hook of the harness whose accounts they are (for a provider with no file), else on.
 * No provider is named here: a provider is an extension, and what it says of its accounts is its own.
 */

import {
  type AgentUseProviderFacts,
  type AgentUseSetting,
  type AgentUseState,
  resolveAgentUse,
} from "../../canon/agent-use.js";
import { isMachineSignInProvider } from "../../canon/machine-sign-in.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveProviderAgentUseSwitchWithPlugin } from "../../plugins/provider-runtime.js";
import { normalizeProviderId } from "../provider-id.js";
import {
  getRouterDerivedAccounts,
  getRouterManagementView,
  isRouterDerivedProfile,
} from "../providers/router-management-view.js";
import { resolveRouterServiceFamily } from "../providers/router-service-family.js";
import { isRouterSubscriptionAccount } from "./owner-billing-read.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

type RouterDerivedAgentUseLookup =
  | { kind: "subscription"; canonicalProvider?: string }
  | { kind: "cold" }
  | { kind: "stored-setting"; canonicalProvider?: string };

function routerDerivedAgentUseLookup(
  store: Pick<AuthProfileStore, "profiles" | "agentUse"> | undefined,
  profileId: string | undefined,
): RouterDerivedAgentUseLookup | undefined {
  if (!store?.profiles || !profileId) {
    return undefined;
  }
  const storedProfiles = store.profiles as Record<string, unknown>;
  if (!isRouterDerivedProfile(storedProfiles, profileId)) {
    return undefined;
  }
  const entry = store.profiles[profileId];
  if (!entry) {
    return undefined;
  }
  const routerProvider = normalizeProviderId(entry.provider);
  if (!routerProvider) {
    return undefined;
  }
  const hasStoredSetting = store.agentUse?.[profileId] !== undefined;
  const view = getRouterManagementView(routerProvider);
  if (!view) {
    // Management view is cold (e.g. right after gateway startup): treat derived profiles as carrying the
    // switch so `agentsMayUseAccount` fails closed (default off) rather than silently allowing off or unknown accounts.
    return { kind: "cold" };
  }
  const account = getRouterDerivedAccounts(routerProvider, { storedProfiles }).find(
    (candidate) => candidate.profileId === profileId,
  );
  if (!account) {
    return hasStoredSetting ? { kind: "stored-setting" } : { kind: "cold" };
  }
  const mgmtAccount = view.accounts.find((candidate) => candidate.ref === account.ref);
  const family = resolveRouterServiceFamily(account.type);
  if (isRouterSubscriptionAccount(mgmtAccount)) {
    return {
      kind: "subscription",
      ...(family.canonicalProvider ? { canonicalProvider: family.canonicalProvider } : {}),
    };
  }
  if (hasStoredSetting) {
    return {
      kind: "stored-setting",
      ...(family.canonicalProvider ? { canonicalProvider: family.canonicalProvider } : {}),
    };
  }
  return undefined;
}

type VirtualAccountAgentUseMeta = {
  accountKind?: "api" | "subscription" | "included";
};

/**
 * Reads optional virtual-account transport fields carried on a routed credential (`via` + canon `accountKind`)
 * without coupling this module to the adapter seam.
 */
function readVirtualAccountAgentUseMeta(entry: AuthProfileCredential | undefined): VirtualAccountAgentUseMeta | undefined {
  if (!entry || typeof entry !== "object") {
    return undefined;
  }
  const raw = entry as AuthProfileCredential & { via?: unknown; accountKind?: unknown };
  if (!raw.via || typeof raw.via !== "object" || Array.isArray(raw.via)) {
    return undefined;
  }
  const kind = raw.accountKind;
  const accountKind = kind === "api" || kind === "subscription" || kind === "included" ? kind : undefined;
  return { ...(accountKind ? { accountKind } : {}) };
}

/** Whether this account is a sign-in (direct, routed virtual subscription/included, or legacy router-derived subscription), which carries the switch. */
export function carriesAgentUseSwitch(
  entry: AuthProfileCredential | undefined,
  store?: Pick<AuthProfileStore, "profiles" | "agentUse">,
  profileId?: string,
): boolean {
  if (entry?.type === "oauth" || entry?.type === "token" || entry?.type === "machine") {
    return true;
  }
  const virtualMeta = readVirtualAccountAgentUseMeta(entry);
  if (virtualMeta) {
    if (virtualMeta.accountKind === "subscription" || virtualMeta.accountKind === "included") {
      return true;
    }
    return Boolean(profileId && store?.agentUse?.[profileId] !== undefined);
  }
  return Boolean(entry && routerDerivedAgentUseLookup(store, profileId));
}

/**
 * What `provider`'s own source says of its accounts' switch, field by field: the default from its catalogue file, else
 * its extension's `agentUseSwitch` declaration; the note, with the links that follow it, the same way. Undefined when
 * neither says anything, so the default is on.
 */
export function agentUseProviderFacts(
  provider: string,
  options?: { config?: PlayerOneConfig; workspaceDir?: string; env?: NodeJS.ProcessEnv },
): AgentUseProviderFacts | undefined {
  const account = curatedProviderAccount(provider);
  const extensionFacts = resolveProviderAgentUseSwitchWithPlugin({
    provider,
    ...(options?.config ? { config: options.config } : {}),
    ...(options?.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    ...(options?.env ? { env: options.env } : {}),
  });
  const byDefault = account?.agentUseDefault ?? extensionFacts?.default;
  const note = account?.agentUseNote ?? extensionFacts?.note;
  // The links go with the note they follow, from the same source.
  const catalogueLinks = account?.agentUseNoteLinks;
  const noteLinks = account?.agentUseNote
    ? catalogueLinks && { label: catalogueLinks.label, urls: [...catalogueLinks.urls] }
    : extensionFacts?.noteLinks;
  if (!byDefault && !note) {
    return undefined;
  }
  return {
    ...(byDefault ? { default: byDefault } : {}),
    ...(note ? { note } : {}),
    ...(note && noteLinks ? { noteLinks } : {}),
  };
}

/** The switch of a sign-in account of `provider` with this setting. */
export function agentUseOfProvider(provider: string, setting: AgentUseSetting | undefined): AgentUseState {
  const facts = agentUseProviderFacts(provider);
  return resolveAgentUse({ ...(setting ? { setting } : {}), ...(facts ? { provider: facts } : {}) });
}

/** An account's switch as the store holds it, or undefined for an account that is no sign-in (or is not there). */
export function accountAgentUse(store: AuthProfileStore, profileId: string): AgentUseState | undefined {
  const entry = store.profiles[profileId];
  if (!entry) {
    return undefined;
  }
  if (entry.type === "oauth" || entry.type === "token" || entry.type === "machine") {
    return agentUseOfProvider(entry.provider, store.agentUse?.[profileId]);
  }
  const setting = store.agentUse?.[profileId];
  const virtualMeta = readVirtualAccountAgentUseMeta(entry);
  if (virtualMeta) {
    if (virtualMeta.accountKind !== "subscription" && virtualMeta.accountKind !== "included" && !setting) {
      return undefined;
    }
    // A machine-sign-in provider's off-by-default switch is scoped strictly to `type: "machine"` credentials;
    // routed virtual accounts follow standard `accountKind` and operator settings.
    if (isMachineSignInProvider(entry.provider)) {
      return resolveAgentUse({ ...(setting ? { setting } : {}) });
    }
    return agentUseOfProvider(entry.provider, setting);
  }
  const routerLookup = routerDerivedAgentUseLookup(store, profileId);
  if (!routerLookup) {
    return undefined;
  }
  if (routerLookup.kind === "cold") {
    return resolveAgentUse({ ...(setting ? { setting } : {}), provider: { default: "off" } });
  }
  return agentUseOfProvider(routerLookup.canonicalProvider ?? entry.provider, setting);
}

/** Whether agents may use this account: yes for one with no switch (a key), else what its switch says. */
export function agentsMayUseAccount(store: AuthProfileStore, profileId: string): boolean {
  return accountAgentUse(store, profileId)?.allowed ?? true;
}

export type AgentUseWrite =
  | { ok: true; setting: AgentUseSetting }
  | { ok: false; error: "unknown_account" | "no_switch" | "unwritten" };

/**
 * Sets one account's switch, recording who and when, through the store's locked update. Refused for an account that
 * is not there or is no sign-in. `by` is `operator` from Accounts, or the confirming session with its why.
 */
export async function setAccountAgentUse(
  params: { profileId: string; allowed: boolean; by: string; now?: number; agentDir?: string },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<AgentUseWrite> {
  const setting: AgentUseSetting = {
    allowed: params.allowed,
    by: params.by,
    at: new Date(params.now ?? Date.now()).toISOString(),
  };
  let refused: "unknown_account" | "no_switch" | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const entry = fresh.profiles[params.profileId];
      if (!entry) {
        refused = "unknown_account";
        return false;
      }
      if (!carriesAgentUseSwitch(entry, fresh, params.profileId)) {
        refused = "no_switch";
        return false;
      }
      fresh.agentUse = { ...fresh.agentUse, [params.profileId]: setting };
      return true;
    },
  });
  if (refused) {
    return { ok: false, error: refused };
  }
  return store ? { ok: true, setting } : { ok: false, error: "unwritten" };
}
