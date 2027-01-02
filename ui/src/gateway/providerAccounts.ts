import type { GatewayClient } from "./client";
import type { AccountKind } from "@/lib/accountKind";
import { parseVirtualVia, type VirtualAccountVia } from "@/lib/accountPoolDisplay";
import { parseAccountTraining, parseAccountUses, type AccountTrainingInfo, type AccountUsesView } from "@/lib/accountUse";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { parseMachineSignInRow } from "@/lib/machineSignIn";
import { parseOwnerBillingView, type OwnerBillingView } from "@/lib/ownerBilling";
import { parseProviderLinks, type ProviderPageLinks } from "@/lib/provider-links";
import {
  extensionStatusFromWire,
  headerChipModeFromWire,
  parseProviderUiMeta,
  type ProviderExtensionStatus,
  type ProviderHeaderChipMode,
  type ProviderUiMeta,
} from "@/lib/providerConnectCards";
export type { VirtualAccountVia, ProviderExtensionStatus, ProviderHeaderChipMode, ProviderUiMeta };

/**
 * Account identity parsed by the runtime for an OAuth provider (Claude /
 * ChatGPT subscriptions). The access token never reaches the browser -- only
 * this parsed shape does, sourced from `onboard.status`.
 */
export type ProviderAccount = {
  provider: string;
  /** Stable auth-profile id (`provider:default`, `provider:acct-<8 hex>` for a
   *  newer second account), from onboard.status.
   *  Distinguishes two accounts of the same provider; never parse it for identity. */
  profileId?: string;
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  profileSource: "oauth" | "api_key";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  orgName?: string;
  rateTier?: string;
  accountId?: string;
  fetchedAt: number;
  /** Raw provider-specific fields (subscription status, billing type, etc.). */
  details?: Record<string, unknown>;
  /** Standing operator disable for this account, from onboard.status.
   *  `until` null = until turned back on; otherwise epoch ms. Read it through
   *  `isDisableStanding` -- never by truthiness. */
  disabled?: OperatorAccountDisable;
  /** Canonical account kind (`"api" | "subscription" | "included"`), when reported on onboard.status. */
  accountKind?: AccountKind;
  /** VirtualAccountAdapter transport binding when this account routes through a router (`via`). */
  via?: VirtualAccountVia;
  /** Paid extra usage active on this sign-in (D-1204). */
  paidExtra?: boolean;
  /** Billing phrase reported directly on onboard.status, when present. */
  billingPhrase?: BillingPhrase;
  /** Extension install status reported by onboard.status (`03-step-6-data-driven-ui.md` §2B). */
  extensionStatus?: ProviderExtensionStatus;
  /** Plain-word hint when `extensionStatus === "extension_not_installed"`. */
  missingExtensionHint?: string;
  /** True when the provider itself has been retired (D-1215), so the UI shows "No longer supported" and only Remove. */
  extensionRetired?: boolean;
  /** Header status tile rendering mode from the owning provider manifest. */
  headerChipMode?: ProviderHeaderChipMode;
  /** Manifest display name / logo / familyId for this account's provider. */
  providerDisplay?: ProviderUiMeta;
  /** Unified account-use switches (`uses: { arc, agents, unattended, others }`). */
  uses?: AccountUsesView;
  /** True when the account is paused in its upstream router (`routerPaused`). */
  routerPaused?: boolean;
  /** True when the account is disabled in its upstream router (`disabledInRouter`). */
  disabledInRouter?: boolean;
  /** True when the upstream router flagged this account as needing sign-in again (`routerSignInFailed`). */
  routerSignInFailed?: boolean;
  /** True when the upstream router lists zero models for this account (`notServing`). */
  notServing?: boolean;
  /** True when the upstream router is unreachable (`routerDown`). */
  routerDown?: boolean;
  /** The router refused its management key: usage and sync wait until this time (epoch ms). Chat is unaffected. */
  routerManagementHeldUntil?: number;
  /** Vendor suspension info (`suspendedByProvider`). */
  suspendedByProvider?: { appealUrl?: string };
  /** Whether the account is routable for chat (`routable`). */
  routable?: boolean;
  /** Whether the billing hold step is still open (`placeStepOpen`). */
  placeStepOpen?: boolean;
  /** Vendor data-training policy from the catalogue (`training`). */
  training?: AccountTrainingInfo;
  /** Operator-set connection and per-model billing overrides from `onboard.status` (`ownerBilling`). */
  ownerBilling?: OwnerBillingView;
};

/** Durable operator intent on one account: not to be used, for a time or
 *  until turned back on. */
export type OperatorAccountDisable = {
  until: number | null;
  setAt: number;
  note?: string;
};

/**
 * Is this disable actually in force?
 *
 * THE one owner of the read-side rule, because more than one surface asks:
 * the provider account row and the header chips. The runtime derives expiry
 * at read time and never sweeps the stored entry, and no event fires at the
 * deadline -- so a lapsed disable keeps arriving on the wire, and any caller
 * testing the field for truthiness would report an account as off hours after
 * it came back.
 */
export function isDisableStanding(
  disabled: OperatorAccountDisable | undefined,
  now: number = Date.now(),
): boolean {
  if (!disabled) return false;
  return disabled.until === null || disabled.until > now;
}

/**
 * Signed-in accounts from onboard.status, in two views:
 *  - `byProvider`: one account per provider id (LAST wins) -- back-compat for
 *    callers that only ever expected one account per provider.
 *  - `byProfile`: one account per auth-profile id -- preserves EVERY connected
 *    account so the header can render one chip per account.
 */
/**
 * Is every account of this provider switched off by the operator?
 *
 * Shared: the header dropdown hides such a provider from the glance, and the
 * admin model selector's group header labels it "Off". One derivation, because
 * a header chip disagreeing with the rows beneath it is the same defect as a
 * chain banner disagreeing with its own list.
 *
 * The header is a glance surface, and the operator asked for their own
 * deliberate offs to stop cluttering it. Only operator intent hides here:
 * cooldowns and failures keep their chips, because those are information the
 * operator did not choose and needs to see. This is not the visible-but-
 * unusable rule being broken -- that rule governs CHOOSING surfaces, where
 * hiding an option produces "where did my model go".
 *
 * Provider-level intent is handled separately, by dropping the provider from
 * `providerIds` as the payload is read -- see `providerSwitchedOff` below.
 * This used to be deferred: during the D4 window the `enabled` bit was not
 * enforced for config/auth-connected providers, so a provider marked off might
 * still be serving and hiding it would have left the operator no way to
 * notice. That window is retired (#488): route compile and run-primary
 * admission consult the same set, so "provider off" is now simply true, and
 * hiding follows the truth.
 */
/**
 * Did the operator switch this family's provider off entirely?
 *
 * Broader than `allAccountsOperatorDisabled`: that asks whether every account
 * was individually switched off, this asks whether the provider itself was.
 * Both hide, because both are the operator's own deliberate intent; automatic
 * states like a cooldown never do.
 */
export function providerFamilySwitchedOff(
  accounts: ProviderAccountsMap | null,
  matchesFamily: (provider: string) => boolean,
): boolean {
  const off = accounts?.switchedOffProviders;
  if (!off || off.length === 0) return false;
  return off.some((provider) => matchesFamily(provider));
}

export function allAccountsOperatorDisabled(
  accounts: ProviderAccountsMap | null,
  matchesFamily: (provider: string) => boolean,
  now: number,
): boolean {
  if (!accounts) return false;
  const source = accounts.profiles ? Object.values(accounts.profiles) : Object.values(accounts.byProfile);
  const familyAccounts = source.filter((account) => matchesFamily(account.provider));
  if (familyAccounts.length === 0) return false;
  return familyAccounts.every((account) => isDisableStanding(account.disabled, now));
}

/** Minimal per-profile projection from onboard.status, present for EVERY stored profile row
 *  (including unnamed API keys that carry no `account` or `customName` and therefore do not enter `byProfile`). */
export type ProviderProfileRow = {
  id: string;
  provider: string;
  type?: string;
  /** A sign-in held on a computer: the email Arc expects to be signed in there, when it has one. */
  signInEmail?: string;
  accountKind?: AccountKind;
  customName?: string;
  disabled?: OperatorAccountDisable;
  via?: VirtualAccountVia;
  paidExtra?: boolean;
  billingPhrase?: BillingPhrase;
  extensionStatus?: ProviderExtensionStatus;
  missingExtensionHint?: string;
  extensionRetired?: boolean;
  headerChipMode?: ProviderHeaderChipMode;
  providerDisplay?: ProviderUiMeta;
  uses?: AccountUsesView;
  routerPaused?: boolean;
  disabledInRouter?: boolean;
  routerSignInFailed?: boolean;
  notServing?: boolean;
  routerDown?: boolean;
  routerManagementHeldUntil?: number;
  suspendedByProvider?: { appealUrl?: string };
  routable?: boolean;
  placeStepOpen?: boolean;
  training?: AccountTrainingInfo;
  ownerBilling?: OwnerBillingView;
};

/** Static usage kind declared by a provider's plugin manifest (`providerUsage[id].usageKind`) on `onboard.status`. */
export type ProviderUsageKindMeta = {
  usageKind: "cpa-key-billing";
  displayName: string;
};

export type ProviderAccountsMap = {
  byProvider: Record<string, ProviderAccount>;
  byProfile: Record<string, ProviderAccount>;
  /** Every stored auth profile row from onboard.status (keyed by profile id), named or unnamed. */
  profiles?: Record<string, ProviderProfileRow>;
  configAccountIds?: Record<string, string[]>;
  /** Static usage kind and display label declared by configured, enabled providers on onboard.status
   *  (keyed by lowercased provider id), so the header keeps a placeholder tile before usage.status answers. */
  usageKinds?: Record<string, ProviderUsageKindMeta>;
  /** Every configured AND operator-enabled provider id from onboard.status
   *  (incl. keyless/local ones like `ollama`/`cloud-ollama` and api-key ones
   *  like `xai`), regardless of whether it has a parsed account. Used to decide
   *  which standing indicators (Ollama/Grok) to show -- they should only appear
   *  where the provider is set up on that instance.
   *
   *  A provider the operator switched off is absent: it can serve nothing, so
   *  the header must not offer it. That is deliberately NOT the same as an
   *  account cooldown or a failure, which keep their chips because the operator
   *  did not choose them and needs to see them. */
  providerIds: string[];
  /** Provider ids (lowercased) the operator switched off. The one fact behind
   *  the `providerIds` exclusion above AND the header's per-family gate: the
   *  Claude/ChatGPT chips are built from account rows rather than this list, so
   *  they need the fact directly or they would keep showing a provider the two
   *  other indicators had already dropped. Absent on an older gateway. */
  switchedOffProviders?: string[];
  /** Per-provider account failover order from onboard.status, provider id ->
   *  ordered profile ids. The order the operator set by dragging account cards
   *  on the Accounts page, and the one the fallback engine tries. Kept so the
   *  header can list several accounts of a provider the same way that page
   *  does; absent on an older runtime. */
  accountOrder?: Record<string, string[]>;
  /** Each provider's catalogue account block (its notes, and how its accounts
   *  are billed), provider id (lowercased) -> the block as onboard.status
   *  attached it. Read by surfaces that know a provider and a credential type
   *  but hold no row, such as the model-switch divider's account label. */
  catalogueAccounts?: Record<string, unknown>;
  /** Each provider's page links from its catalogue file (status, pricing,
   *  terms and the rest), provider id (lowercased) -> the links, parsed so
   *  only https URLs remain. Read by the status links (`providerStatusUrl`)
   *  and the provider panel. */
  catalogueLinks?: Record<string, ProviderPageLinks>;
  /** Per-provider header chip mode from onboard.status manifests (lowercased provider id -> mode). */
  headerChipModes?: Record<string, ProviderHeaderChipMode>;
  /** Per-provider manifest display metadata (lowercased provider id -> displayName/logo/familyId). */
  providerDisplays?: Record<string, ProviderUiMeta>;
};

type OnboardProvider = {
  id: string;
  provider: string;
  source?: string;
  type?: string;
  /** A sign-in held on a computer (`lib/machineSignIn.ts`). */
  machineSignIn?: unknown;
  account?: ProviderAccount;
  accountKind?: AccountKind;
  customName?: string;
  disabled?: OperatorAccountDisable;
  /** The operator switched this row's whole PROVIDER off (providers store
   *  `enabled: false`, #488). Computed runtime-side through the canon
   *  derivation, alias normalisation included, so it is read rather than
   *  re-derived here. Optional only for an older gateway that predates it. */
  providerSwitchedOff?: boolean;
  /** The canonical provider id, on env rows (e.g. an env key's provider). */
  canonicalProvider?: string;
  /** The provider's catalogue account block, attached by the gateway. */
  catalogueAccount?: unknown;
  /** The provider's catalogue page links, attached by the gateway. */
  catalogueLinks?: unknown;
  /** Static usage kind from the provider's manifest, attached by onboard.status. */
  usageKind?: "cpa-key-billing";
  /** Display label for that usage tile, attached beside `usageKind`. */
  usageLabel?: string;
  /** Generic VirtualAccountAdapter transport binding attached by onboard.status. */
  via?: unknown;
  /** Paid extra usage flag attached by onboard.status (D-1204). */
  paidExtra?: boolean;
  /** Billing phrase attached by onboard.status. */
  billing?: unknown;
  billingPhrase?: unknown;
  /** Extension install status & UI metadata attached by onboard.status (Step 6). */
  extensionStatus?: unknown;
  missingExtensionHint?: unknown;
  extensionRetired?: unknown;
  headerChipMode?: unknown;
  providerDisplay?: unknown;
  uses?: unknown;
  agentUse?: unknown;
  routerPaused?: boolean;
  disabledInRouter?: boolean;
  routerSignInFailed?: boolean;
  notServing?: boolean;
  routerDown?: boolean;
  routerManagementHeldUntil?: number;
  suspendedByProvider?: { appealUrl?: string };
  routable?: boolean;
  placeStepOpen?: boolean;
  training?: unknown;
  ownerBilling?: unknown;
};

// onboard.status reads from disk (plus a cooldown-guarded backfill), so it's
// cheap; a short client cache just coalesces the three header dropdowns that
// each want the same map.
const ACCOUNTS_CACHE_TTL_MS = 60_000;

let cache: { data: ProviderAccountsMap; fetchedAt: number } | null = null;
let inflight: Promise<ProviderAccountsMap | null> | null = null;
let cacheEpoch = 0;

const refreshListeners = new Set<() => void>();

/** Subscribe to forced-refresh signals (a provider was added or removed).
 *  Returns an unsubscribe function. The accounts hook subscribes so the header
 *  "signed in as ..." line updates as soon as a credential changes. */
export function subscribeProviderAccountsRefresh(fn: () => void): () => void {
  refreshListeners.add(fn);
  return () => {
    refreshListeners.delete(fn);
  };
}

/** Drop the cache and notify subscribers to refetch now. Call after a provider
 *  is added, removed, or re-authenticated. */
export function invalidateProviderAccounts(): void {
  cacheEpoch += 1;
  cache = null;
  inflight = null;
  for (const fn of refreshListeners) fn();
}

export function getCachedProviderAccounts(): ProviderAccountsMap | null {
  return cache?.data ?? null;
}

const EMPTY_ACCOUNTS: ProviderAccountsMap = {
  byProvider: {},
  byProfile: {},
  profiles: {},
  usageKinds: {},
  providerIds: [],
  switchedOffProviders: [],
  accountOrder: {},
};

/** Fetch onboard.status and reduce it to per-provider AND per-profile account
 *  maps. Returns the last good cache on failure so the header never flickers an
 *  empty state. */
export async function loadProviderAccounts(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderAccountsMap | null> {
  if (gw.status !== "connected") return null;

  if (!opts.force && cache && Date.now() - cache.fetchedAt < ACCOUNTS_CACHE_TTL_MS) {
    return cache.data;
  }

  if (!inflight) {
    const requestEpoch = cacheEpoch;
    inflight = gw.request("onboard.status", {}).then(
      (res) => {
        if (requestEpoch !== cacheEpoch) return null;
        inflight = null;
        if (!res || !("ok" in res) || !res.ok || !res.payload) return cache?.data ?? EMPTY_ACCOUNTS;
        const payload = res.payload as {
          providers?: OnboardProvider[];
          accountOrder?: Record<string, string[]>;
        };
        const providers = payload.providers ?? [];
        const accountOrder = payload.accountOrder ?? {};
        const switchedOff = new Set<string>();
        const byProvider: Record<string, ProviderAccount> = {};
        const byProfile: Record<string, ProviderAccount> = {};
        const profiles: Record<string, ProviderProfileRow> = {};
        const configAccountIds: Record<string, string[]> = {};
        const usageKinds: Record<string, ProviderUsageKindMeta> = {};
        const providerIds: string[] = [];
        const catalogueAccounts: Record<string, unknown> = {};
        const catalogueLinks: Record<string, ProviderPageLinks> = {};
        const headerChipModes: Record<string, ProviderHeaderChipMode> = {};
        const providerDisplays: Record<string, ProviderUiMeta> = {};
        const installedProviders = new Set<string>();
        for (const p of providers) {
          const via = parseVirtualVia(p.via);
          const billingPhrase = billingPhraseFromWire(p.billingPhrase ?? p.billing);
          const links = parseProviderLinks(p.catalogueLinks);
          const extensionStatus = extensionStatusFromWire(p.extensionStatus);
          const missingExtensionHint =
            typeof p.missingExtensionHint === "string" && p.missingExtensionHint.trim()
              ? p.missingExtensionHint.trim()
              : undefined;
          const extensionRetired = p.extensionRetired === true;
          const headerChipMode = headerChipModeFromWire(p.headerChipMode);
          const providerDisplay = parseProviderUiMeta(p.providerDisplay);
          const uses = parseAccountUses(p.uses, p.agentUse);
          const training = parseAccountTraining(p.training);
          const ownerBilling = parseOwnerBillingView(p.ownerBilling);
          if (p.catalogueAccount !== undefined) {
            for (const id of [p.provider, p.canonicalProvider]) {
              if (id) catalogueAccounts[id.toLowerCase()] = p.catalogueAccount;
            }
          }
          if (links) {
            for (const id of [p.provider, p.canonicalProvider]) {
              if (id) catalogueLinks[id.toLowerCase()] = links;
            }
          }
          if (p.provider) {
            const lowerProv = p.provider.toLowerCase();
            if (providerDisplay && !providerDisplays[lowerProv]) {
              providerDisplays[lowerProv] = providerDisplay;
            }
            if (extensionStatus !== "extension_not_installed") {
              installedProviders.add(lowerProv);
              if (headerChipMode) {
                // Prefer active usage/sign-in over token-count/none if a provider has multiple profiles.
                const prev = headerChipModes[lowerProv];
                const rank = (m?: ProviderHeaderChipMode) =>
                  m === "usage" ? 3 : m === "sign-in" ? 2 : m === "token-count" ? 1 : 0;
                if (rank(headerChipMode) >= rank(prev)) {
                  headerChipModes[lowerProv] = headerChipMode;
                }
              }
            }
          }
          // Record EVERY configured provider id (even keyless/account-less ones),
          // so the header can decide whether a standing indicator is set up here.
          // A provider the operator switched off is dropped from providerIds
          // rather than filtered at each call site.
          if (p.providerSwitchedOff && p.provider) switchedOff.add(p.provider.toLowerCase());
          if (p.provider && extensionStatus !== "extension_not_installed" && !providerIds.includes(p.provider)) {
            providerIds.push(p.provider);
          }
          const isProfileRow =
            p.source === "profile" ||
            (!p.source && Boolean(p.id) && !p.id.startsWith("env:") && !p.id.endsWith(":config"));
          if (isProfileRow && p.id && p.provider) {
            const signInEmail = parseMachineSignInRow(p.machineSignIn)?.email;
            profiles[p.id] = {
              id: p.id,
              provider: p.provider,
              ...(p.type ? { type: p.type } : {}),
              ...(signInEmail ? { signInEmail } : {}),
              ...(p.accountKind ? { accountKind: p.accountKind } : {}),
              ...(p.customName ? { customName: p.customName } : {}),
              ...(p.disabled ? { disabled: p.disabled } : {}),
              ...(via ? { via } : {}),
              ...(p.paidExtra === true ? { paidExtra: true } : {}),
              ...(billingPhrase ? { billingPhrase } : {}),
              ...(extensionStatus ? { extensionStatus } : {}),
              ...(missingExtensionHint ? { missingExtensionHint } : {}),
              ...(extensionRetired ? { extensionRetired: true } : {}),
              ...(headerChipMode ? { headerChipMode } : {}),
              ...(providerDisplay ? { providerDisplay } : {}),
              ...(uses ? { uses } : {}),
              ...(p.routerPaused === true ? { routerPaused: true } : {}),
              ...(p.disabledInRouter === true ? { disabledInRouter: true } : {}),
              ...(p.routerSignInFailed === true ? { routerSignInFailed: true } : {}),
              ...(p.notServing === true ? { notServing: true } : {}),
              ...(p.routerDown === true ? { routerDown: true } : {}),
              ...(typeof p.routerManagementHeldUntil === "number"
                ? { routerManagementHeldUntil: p.routerManagementHeldUntil }
                : {}),
              ...(p.suspendedByProvider ? { suspendedByProvider: p.suspendedByProvider } : {}),
              ...(typeof p.routable === "boolean" ? { routable: p.routable } : {}),
              ...(p.placeStepOpen === true ? { placeStepOpen: true } : {}),
              ...(training ? { training } : {}),
              ...(ownerBilling ? { ownerBilling } : {}),
            };
          }
          const isConfig = p.source === "config" || (!p.source && p.id?.endsWith(":config"));
          if (isConfig && p.id && p.provider && extensionStatus !== "extension_not_installed") {
            const list = (configAccountIds[p.provider.toLowerCase()] ??= []);
            if (!list.includes(p.id)) list.push(p.id);
          }
          if (p.provider && p.usageKind === "cpa-key-billing" && extensionStatus !== "extension_not_installed") {
            const key = p.provider.toLowerCase();
            if (!usageKinds[key]) {
              usageKinds[key] = { usageKind: p.usageKind, displayName: p.usageLabel ?? p.provider };
            }
          }
          // Machine sign-ins (`type: "machine"`) stay in `profiles` for name/disable lookup but never enter `byProfile`,
          // which drives pool/OAuth/via header chips (`buildProfileUsageChips`).
          if (p.type === "machine") continue;
          if (!p.account && !p.customName && !via && extensionStatus !== "extension_not_installed") continue;
          // Tag the account with its profile id (onboard's per-profile entry id)
          // and provider so a chip can be matched back to it.
          const account: ProviderAccount = {
            ...(p.account ?? {
              profileSource: p.type === "oauth" || p.accountKind === "subscription" ? "oauth" : "api_key",
              fetchedAt: 0,
            }),
            provider: p.provider,
            profileId: p.id,
            customName: p.customName,
            disabled: p.disabled,
            ...(p.accountKind ? { accountKind: p.accountKind } : {}),
            ...(via ? { via } : {}),
            ...(p.paidExtra === true ? { paidExtra: true } : {}),
            ...(billingPhrase ? { billingPhrase } : {}),
            ...(extensionStatus ? { extensionStatus } : {}),
            ...(missingExtensionHint ? { missingExtensionHint } : {}),
            ...(extensionRetired ? { extensionRetired: true } : {}),
            ...(headerChipMode ? { headerChipMode } : {}),
            ...(providerDisplay ? { providerDisplay } : {}),
            ...(uses ? { uses } : {}),
            ...(p.routerPaused === true ? { routerPaused: true } : {}),
            ...(p.disabledInRouter === true ? { disabledInRouter: true } : {}),
            ...(p.routerSignInFailed === true ? { routerSignInFailed: true } : {}),
            ...(p.notServing === true ? { notServing: true } : {}),
            ...(p.routerDown === true ? { routerDown: true } : {}),
            ...(typeof p.routerManagementHeldUntil === "number"
              ? { routerManagementHeldUntil: p.routerManagementHeldUntil }
              : {}),
            ...(p.suspendedByProvider ? { suspendedByProvider: p.suspendedByProvider } : {}),
            ...(typeof p.routable === "boolean" ? { routable: p.routable } : {}),
            ...(p.placeStepOpen === true ? { placeStepOpen: true } : {}),
            ...(training ? { training } : {}),
            ...(ownerBilling ? { ownerBilling } : {}),
          };
          // byProfile keeps EVERY account (the per-chip join source).
          byProfile[p.id] = account;
          // byProvider keeps the labelled compat view (last account wins).
          if (account.customName || account.email || account.planLabel) {
            byProvider[p.provider] = account;
          }
        }
        for (const off of switchedOff) {
          delete usageKinds[off];
          delete headerChipModes[off];
          delete configAccountIds[off];
        }
        const data: ProviderAccountsMap = {
          byProvider,
          byProfile,
          profiles,
          configAccountIds,
          usageKinds,
          providerIds: providerIds.filter((id) => !switchedOff.has(id.toLowerCase()) && installedProviders.has(id.toLowerCase())),
          switchedOffProviders: [...switchedOff],
          accountOrder,
          catalogueAccounts,
          catalogueLinks,
          headerChipModes,
          providerDisplays,
        };
        cache = { data, fetchedAt: Date.now() };
        return data;
      },
      () => {
        if (requestEpoch !== cacheEpoch) return null;
        inflight = null;
        return cache?.data ?? EMPTY_ACCOUNTS;
      },
    );
  }

  return inflight;
}

/**
 * The accounts as they are now, or null when they can't be read. For a line that must not name an account that is gone:
 * `loadProviderAccounts` answers a failed read with its last good copy, however old.
 */
export async function readProviderAccountsNow(gw: GatewayClient): Promise<ProviderAccountsMap | null> {
  const before = cache;
  const data = await loadProviderAccounts(gw, { force: true });
  // Only a read that succeeded replaces the copy.
  return cache !== null && cache !== before && cache.data === data ? data : null;
}
