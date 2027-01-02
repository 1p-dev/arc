import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { toast } from "sonner";
import { Plus, TriangleAlert, Zap } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { useRoutingApi } from "@/gateway/routing";
import type { PoolHarnessSignInRefView } from "@/gateway/accountPools";
import {
  createAccountPool,
  DEFAULT_POOL_ID,
  deleteAccountPool,
  listAccountPools,
  PoolConflictError,
  poolDisconnectConfirmOf,
  PoolOrphansError,
  removeAccountFromPool,
  setAccountAddTarget,
  updateAccountPool,
  useAccountPools,
  type AccountPool,
  type AccountPoolRef,
  type PoolDeleteRefusal,
} from "@/gateway/accountPools";
import { isPoolDeleteRefusal } from "@/lib/pool-delete-refusal";
import { disconnectStopNote, disconnectThenApply } from "@/lib/poolMembershipDisconnect";
import { storedProviderOfChoice } from "@/components/add-account/catalogue";
import {
  PoolMembershipDialog,
  type PoolMembershipAccount,
  type PoolMembershipAsk,
} from "@/components/settings/pools/PoolMembershipDialog";
import { useRoutingProfiles } from "@/gateway/routingProfiles";
import {
  invalidateProviderUsage,
  clearAccountCooldown,
  providerHealthIndicatesSignedOut,
  providerUsageIndicatesSignedOut,
  type CooldownRouterHold,
  type ProviderIssue,
  type ProviderUsageSnapshot,
} from "@/gateway/providerUsage";
import { useProviderCooldowns, useProviderHealth, useProviderUsage } from "@/gateway/jobsApi";
import { accountTestFailureTitle, accountTestPassLine, testAccount } from "@/gateway/accountTest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import type { AccountDetailActions } from "@/components/provider-detail/AccountActionBar";
import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { isPlayerOneTrialProvider } from "@/components/add-account/playerOnePlans";
import {
  providerDefs,
  quickAddProvidersFromAvailable,
  setupIdForProvider,
} from "@/components/setup/provider-defs";
import { providerDisplayName } from "@/lib/provider-display";
import { routerConnectedAccountName } from "@/lib/routerReplaceConfirm";
import { ProviderLogo } from "@/components/ProviderLogo";
import { usageBarColor } from "@/components/UsageBar";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { LimitResetMark } from "@/components/limit-resets/LimitResetMark";
import {
  billingPhraseFromWire,
  switchOnBillLine,
  switchOnWarningLine,
  type BillingPhrase,
  type SwitchOnBilling,
} from "@/lib/billingPhrase";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { UpdateRoutingButton } from "@/components/settings/UpdateRoutingButton";
import { MigrateConsentDialog } from "@/components/settings/MigrateConsentDialog";
import { DisconnectReferencesDialog } from "@/components/settings/DisconnectReferencesDialog";
import { DisconnectConfigEntriesDialog } from "@/components/settings/DisconnectConfigEntriesDialog";
import {
  configCleanupNoticeOf,
  configEntriesConfirmOf,
  type DisconnectConfigEntriesAsk,
} from "@/gateway/disconnectConfigEntries";
import {
  accountDependentsLeftOf,
  referencesLeftOf,
  type AccountDependentsLeft,
  type ReferencesLeft,
} from "@/gateway/disconnectReferences";
import { meaningIndexUsesProvider } from "@/components/routing-list/copy";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import { ProvidersBillLine, type BillLineAccount } from "@/components/settings/used-for/ProvidersBillLine";
import { kindsWithNothingAutomatic } from "@/components/settings/used-for/quietKinds";
import { clearedWithPlanAnswer } from "@/components/settings/used-for/usedForWords";
import {
  type AccountPlace,
  confirmUsedFor,
  type PlanAnswerGiven,
  readUsedFor,
  setUsedForPlace,
  usedByItself,
  type UsedForAnswer,
  UsedForBillingChangedError,
  usedForBillingRefusedMessage,
  type UsedForPlaces,
  type UsedForShownBilling,
} from "@/gateway/accountUsedFor";
import { pauseAccountInRouter, setAccountUse } from "@/gateway/accountUseApi";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import {
  useRegisterAccountCount,
  useRegisterNewPoolTrigger,
  useRegisterProviderAddTrigger,
} from "@/components/settings/provider-add-trigger";
import {
  accountPlan,
  accountRowSubline,
  accountRowTag,
  accountServiceKey,
  accountServiceLogoId,
  deriveLegacyOrderFromFlat,
  filterPoolAccounts,
  isRouterConnectionRow,
  isViaAccount,
  nextDefaultPoolName,
  orderAccountsForPool,
  parseVirtualVia,
  reorderFlatIds,
  type VirtualAccountVia,
} from "@/lib/accountPoolDisplay";
import { PoolHeaderStrip } from "@/components/settings/pools/PoolHeaderStrip";
import { CreatePoolDialog } from "@/components/settings/pools/CreatePoolDialog";
import { PoolEditor } from "@/components/settings/pools/PoolEditor";
import { usePoolSaveQueue } from "@/components/settings/pools/usePoolSaveQueue";
import {
  conflictAttempts,
  describeUnsavedAttempts,
  detectSingleKindToggle,
  planNullRevisionRepair,
  type PoolAttemptedEdit,
  type PoolConflictFormatContext,
  type PoolConflictState,
} from "@/components/settings/pools/poolConflict";
import type { PoolAddableAccount } from "@/components/settings/pools/PoolAddAccountControl";
import type { PoolAdvancedPatch } from "@/components/settings/pools/PoolAdvancedSection";
import { useProjectOptional } from "@/contexts/ProjectContext";
import {
  isPlainCompletionsKey,
  keyStatus,
  type ApiKeyRecord,
} from "@/pages/api-keys/key-format";
import {
  RoutersConnectionBlock,
  type RouterConnectionCardItem,
} from "@/components/settings/pools/RoutersConnectionBlock";
import type { UnpooledAccountItem } from "@/components/settings/pools/UnpooledAccountsSection";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
// The choosing surfaces' shared presentation module owns availability copy and
// tones (ruling 23). This row states an ACCOUNT-scoped sentence the module's
// model-scoped one cannot, but the deadline FORMAT is the same fact on every
// surface, so it is imported rather than restated -- a 12-hour clock, or any
// other change, then moves everywhere at once.
import {
  formatAvailabilityUntil,
  GROUP_SWITCHED_OFF_ROW_CLASSES,
  UNAVAILABLE_CONFIG_ROW_CLASSES,
} from "@/lib/modelAvailability";
import { isDisableStanding } from "@/gateway/providerAccounts";
import {
  extensionStatusFromWire,
  headerChipModeFromWire,
  parseAccountNotes,
  parseConnectableProviders,
  parseProviderUiMeta,
  type ConnectableProvider,
  type ProviderAccountNotes,
  type ProviderExtensionStatus,
  type ProviderHeaderChipMode,
  type ProviderUiMeta,
} from "@/lib/providerConnectCards";
import { ACCOUNT_KINDS, type AccountKind } from "@/lib/accountKind";
import { planUnanswered, savedPlanOf } from "@/lib/planQuestion";
import { accountKindFor, type AccountKindEvidence } from "@/lib/providerAccountKind";
import { parseProviderLinks, type ProviderPageLinks } from "@/lib/provider-links";
import { accountPageName as accountName, accountPageNames } from "@/lib/accountPageName";
import {
  isAccountNotUsedInArc,
  machineOverlapLine as buildMachineOverlapLine,
  matchingMachineComputers,
  parseAccountTraining,
  parseAccountUses,
  type AccountTrainingInfo,
  type AccountUseSwitch,
  type AccountUsesView,
} from "@/lib/accountUse";
import {
  configEntryRunsWithoutKey,
  endpointLocationFromConfigEntry,
  keylessProviderIdsFromAvailable,
} from "@/lib/keyless-config-provider";
import { parseProviderOfferKinds, ROUTING_KIND_LABELS, type ProviderOfferKind, type RoutingKind } from "@/lib/provider-kinds";
import { accountCooldownDescription } from "@/lib/cooldown-copy";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";
import { signInNoAnswerMessage } from "@/lib/signInErrors";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import {
  computerOf,
  isMachineSignInAccountRow,
  machineSignInUsage,
  machineWeekWindow,
  onlyHarnessLabel,
  parseMachineSignInRow,
  type MachineSignInRow,
} from "@/lib/machineSignIn";
import { accountRowUsageWindow } from "@/lib/accountRowUsageWindow";
import {
  MachineSignInIdentity,
  MachineSignInStatusChip,
  MachineWeekLeftBar,
} from "@/components/settings/machine-sign-in/MachineSignInRowParts";
import { HarnessSignInsSection } from "@/components/settings/machine-sign-in/HarnessSignInsSection";
import {
  confirmIdentityParamsOf,
  type SignInConfirmRefusal,
  type SignInIdentityActionTarget,
  type SignInUsageInfo,
} from "@/components/settings/machine-sign-in/sign-in-identity-helpers";
import { signInDefaultName, signInPlaceLabel } from "@/components/settings/machine-sign-in/sign-in-helpers";
import {
  isConfirmSignInIdentityRefused,
  useHarnessManagerSource,
  type HarnessesQuotaResponse,
  type HarnessesSignInsListResponse,
  type MachineQuotaSnapshot,
  type MachineSignInRecord,
} from "@/gateway/harnessManager";
import { HARNESS_POOL_METHOD, harnessSettingsFault, type HarnessPoolView } from "@/gateway/harnessPool";
import { ALWAYS_HARNESSES, harnessLabel } from "@/pages/admin/harnesses/model";
import type { HarnessWithoutPool } from "@/components/settings/pools/HarnessesWithoutPool";
import type { PoolUsedByHarnessRef } from "@/components/settings/pools/PoolUsedBySection";
import { MachineSignInFooter } from "@/components/settings/machine-sign-in/MachineSignInFooter";
import { parseAgentUse, type AgentUseView } from "@/lib/agentUse";
import type { OwnerBillingModelItem } from "@/components/settings/owner-billing/ModelBillingOverrides";
import { setConnectionOwnerBilling, setModelOwnerBilling } from "@/gateway/ownerBillingApi";
import { parseOwnerBillingView, type OwnerBillingMode, type OwnerBillingView } from "@/lib/ownerBilling";
import {
  getRouterPanelStatus,
  isCliProxyRouterProviderId,
  isRouterManagementLink,
  ROUTER_INSTANCE_ID_RE,
  routerPanelLaunchPath,
  syncRouterPanel,
} from "@/gateway/routerPanelApi";
import { PlayerOnePlanRemoveDialog } from "@/components/settings/PlayerOnePlanRemoveDialog";
import { playerOnePlanRemoveAskOf, type PlayerOnePlanRemoveAsk } from "@/gateway/playerOnePlanRemove";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parsed account identity attached to an OAuth provider by the runtime. */
type AccountProfile = {
  provider: string;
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
};

type ProviderInfo = {
  /** #488 projection: the operator switched this whole provider off. Computed
   *  runtime-side through the canon derivation with the alias-aware normaliser
   *  (kimi-code -> kimi), so the UI consumes an ANSWER and never re-derives it.
   *  Always present on every row kind; `false` is a real "on", not an absence. */
  providerSwitchedOff?: boolean;
  /** What can bill once this switched-off row's provider is on (onboard.status). */
  switchOnCanBill?: SwitchOnBilling;
  /** True when turning this switched-off row's provider on ends the Player One free trial (onboard.status). */
  switchOnEndsTrial?: boolean;
  id: string;
  provider: string;
  source: "profile" | "env" | "config";
  type?: string;
  /** config rows: the entry holds no key (a keyless local endpoint). */
  keyless?: true;
  /** Keyless config rows: `"this machine"` or the endpoint's host name alone (onboard.status). */
  endpointLocation?: string;
  preview?: string;
  account?: AccountProfile;
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  /** Standing operator disable for this account, from onboard.status. `until`
   *  null = permanent (until re-enabled); otherwise epoch ms. The runtime
   *  derives expiry at read time rather than sweeping the store, so a lapsed
   *  entry can still appear here -- see standingOperatorDisable. */
  disabled?: { until: number | null; setAt: number; note?: string };
  /** Canonical provider id for env rows (e.g. GEMINI_API_KEY -> "google"). */
  canonicalProvider?: string;
  /** env rows: "config" = 1p.json env.vars (config-removable); "process" =
   *  baked container/systemd env (migratable to the store, not config-removable). */
  envSource?: "config" | "process";
  /** env rows: true when this legacy env credential can be migrated to the store. */
  migratable?: boolean;
  /** The operator marked this account as on a plan when connecting it. */
  accountPlan?: true;
  /** The catalogue's terms and billing notes for this row's provider,
   *  resolved runtime-side (onboard.status) so the UI never maps ids. */
  catalogueAccount?: ProviderAccountNotes;
  /** The catalogue's links to the provider's own pages, parsed so only https URLs remain. */
  catalogueLinks?: ProviderPageLinks;
  /** The kinds of model the row's provider offers, from its catalogue file
   *  (onboard.status), parsed so only kinds this build can name remain. */
  catalogueKinds?: ProviderOfferKind[];
  /** This account's kind ("API", "Subscription" or "Included"), from its own
   *  credential and its provider's catalogue facts, read before the account
   *  block is cut down to its notes. */
  accountKind?: AccountKind;
  /** Where the account was placed (routable or not) and what chat does with it
   *  (onboard.status). Absent on a row with no stored profile, which is routable. */
  place?: "routable" | "not_routable";
  routable?: boolean;
  notRoutableReason?: string;
  /** The last step of adding this account was closed before it was confirmed:
   *  what it can bill for is held off until the operator chooses (onboard.status). */
  placeStepOpen?: true;
  /** Its last sign-in attempt, when that failed or never finished within the
   *  last day and nothing has signed it in since (onboard.status, from the
   *  runtime's durable sign-in record). `summary` is the runtime's words. */
  lastSignIn?: LastSignIn;
  /** A sign-in held on a computer (`type: "machine"`, Google Antigravity): what its row shows (onboard.status). */
  machineSignIn?: MachineSignInRow;
  /** Its "Let my agents use it" switch, on a row a coding harness can use (onboard.status); absent elsewhere. */
  agentUse?: AgentUseView;
  /** Unified account-use switches (`uses: { arc, agents, unattended, others }`) from onboard.status. */
  uses?: AccountUsesView;
  /** The account is paused in its upstream router (`routerPaused`). */
  routerPaused?: boolean;
  /** Vendor data-training facts from the catalogue (`training`). */
  training?: AccountTrainingInfo;
  /** Operator-only billing setting on a router or custom connection (onboard.status); absent elsewhere. */
  ownerBilling?: OwnerBillingView;
  /** A router saved without its address (CLIProxyAPI with no base URL): nothing can reach it (onboard.status). */
  needsAddress?: true;
  /** That router's address, as scheme, host and path only (onboard.status); absent on every other provider. */
  baseUrl?: string;
  /** That router has its management key linked, which an address change moves too (onboard.status). */
  routerKeyLinked?: true;
  /** A CLIProxyAPI router's account, by id or, for a named instance, its stored type (onboard.status). */
  routerType?: "cliproxy";
  /** Generic VirtualAccountAdapter transport binding carried on migrated virtual accounts (absent on direct rows). */
  via?: VirtualAccountVia;
  /** Router connection unreachable / 20 s backoff indicator, when reported on onboard.status. */
  routerDown?: boolean;
  /** The router refused its management key: usage and sync wait until then (epoch ms); chat is unaffected. */
  routerManagementHeldUntil?: number;
  /** Upstream adapter reports this synced account is switched off in its manager. */
  disabledInRouter?: boolean;
  /** Upstream router flagged this account as needing sign-in again. */
  routerSignInFailed?: boolean;
  /** The vendor suspended this account (router or Arc's last call says so); appealUrl is https-only. */
  suspendedByProvider?: { appealUrl?: string };
  /** Upstream adapter lists zero models for this synced account right now. */
  notServing?: boolean;
  /** Paid extra usage active on this sign-in (D-1204). */
  paidExtra?: boolean;
  /** Billing phrase reported directly on onboard.status, when present. */
  billing?: unknown;
  billingPhrase?: BillingPhrase;
  /** Whether the backing provider extension is installed on this gateway (Slice 6D). */
  extensionStatus?: ProviderExtensionStatus;
  /** Human-readable explanation when `extensionStatus === "extension_not_installed"`. */
  missingExtensionHint?: string;
  /** True when the provider itself has been retired (D-1215), so the row shows "No longer supported" and only Remove. */
  extensionRetired?: boolean;
  /** An API key its provider never uses, so no extension is advised for it. */
  keyNeverUsed?: boolean;
  /** Header chip display mode declared by the provider extension manifest. */
  headerChipMode?: ProviderHeaderChipMode;
  /** Display hints declared by the provider extension manifest. */
  providerDisplay?: ProviderUiMeta;
};

function isMachineSignIn(row: Pick<ProviderInfo, "type" | "machineSignIn">): boolean {
  return isMachineSignInAccountRow(row) || row.type === "machine";
}

function usagePlanObservationForRow(
  row: Pick<ProviderInfo, "id" | "via" | "accountKind">,
  snapshots: readonly ProviderUsageSnapshot[] | undefined,
): { plan?: string; observedAt?: number } {
  if (row.via) {
    if (row.accountKind === "api") return {};
    const snap = snapshots?.find((candidate) => candidate.profileId === row.id);
    if (!snap || snap.stale || snap.error || !snap.viaRef || snap.viaRef !== row.via.ref || !snap.plan) return {};
    return { plan: snap.plan, observedAt: snap.planObservedAt };
  }
  const snap = snapshots?.find((candidate) => candidate.profileId === row.id);
  if (!snap || snap.stale || snap.error || !snap.plan) return {};
  return { plan: snap.plan, observedAt: snap.planObservedAt };
}

function connectionDisconnectCountOf(res: {
  ok: boolean;
  error?: { code?: string; details?: unknown };
}): number | undefined {
  if (res.ok || res.error?.code !== "onboard_auth_remove_confirm") return undefined;
  const details = (res.error.details ?? {}) as { derivedCount?: unknown };
  return typeof details.derivedCount === "number" && Number.isInteger(details.derivedCount) && details.derivedCount >= 1
    ? details.derivedCount
    : undefined;
}

type LastSignIn = { at: string; status: "failed" | "unfinished"; summary: string };

/** A well-formed `lastSignIn` from the wire, or nothing. */
function parseLastSignIn(value: unknown): LastSignIn | undefined {
  const v = value as Partial<LastSignIn> | null | undefined;
  if (
    typeof v?.at !== "string" ||
    !Number.isFinite(Date.parse(v.at)) ||
    (v.status !== "failed" && v.status !== "unfinished") ||
    typeof v.summary !== "string"
  ) {
    return undefined;
  }
  return { at: v.at, status: v.status, summary: v.summary };
}

const DISMISSED_SIGN_INS_KEY = "player-one.providers.dismissedSignIns";

function readDismissedSignIns(): Record<string, string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DISMISSED_SIGN_INS_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeDismissedSignIns(value: Record<string, string>): void {
  try {
    window.localStorage.setItem(DISMISSED_SIGN_INS_KEY, JSON.stringify(value));
  } catch {
    // A convenience only; the note simply shows again next time.
  }
}

/** "Last sign-in attempt failed (Mon, 28 Sep, 11:05 CEST): <why>." One shape
 *  for both kinds: the runtime's summary already says which it was. */
function describeLastSignIn(attempt: LastSignIn): string {
  return `Last sign-in attempt failed (${formatLocalInstant(Date.parse(attempt.at))}): ${attempt.summary}.`;
}

type TestResult = {
  // The account's own test, as its provider defines it (providers.testAccount):
  // `method` says which test ran, pass or fail, and `line` is a pass in one line.
  status: "idle" | "testing" | "ok" | "fail";
  method?: string;
  line?: string;
  title?: string;
  error?: string;
  issue?: ProviderIssue;
};

/**
 * The operator disable this account is actually under, or null.
 *
 * A timed disable ends by DERIVATION -- the runtime never sweeps the stored
 * entry -- so onboard.status can still carry one whose moment has passed. The
 * row must read a lapsed entry as not disabled, or it would keep claiming
 * "Disabled until 14:00" at half past.
 */
function standingOperatorDisable(p: ProviderInfo): NonNullable<ProviderInfo["disabled"]> | null {
  return isDisableStanding(p.disabled) ? (p.disabled ?? null) : null;
}

/** "Time left" on a cooldown tag. The rule lives in lib/duration; this keeps
 *  only the wording for a countdown that has run out, which is this surface's
 *  to choose ("expiring" reads better on a tag than "Now"). */
export function formatCooldownRemaining(until: number, now: number = Date.now()): string {
  return formatTimeUntil(until, now) || "expiring";
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const PROVIDER_REFRESH_DEBOUNCE_MS = 150;

/** Keep manual OAuth refresh account-scoped. Provider alone is ambiguous once
 *  more than one subscription of the same provider is connected. */
export function buildOAuthRefreshRequest(provider: string, profileId: string) {
  return { provider, profileId };
}

function credTypeBadge(info: ProviderInfo): string {
  if (info.type === "api_key" || info.source === "env") return "API key";
  if (info.type === "oauth") return "OAuth";
  if (info.type === "token") return "Token";
  return "Profile";
}

function isAccountKind(value: unknown): value is AccountKind {
  return typeof value === "string" && (ACCOUNT_KINDS as readonly string[]).includes(value);
}

/** Every line the Test button produces -- probing, ok, failed --
 *  is the same kind of statement in the same place, so it is one typography
 *  with the colour varying. It used to be four independent choices at 11px,
 *  which showed the moment the failure line grew to read properly and the
 *  success line beside it stayed small. Exported so the tests can assert the
 *  SHARED value rather than a literal: change this and every consumer moves
 *  together, or the assertions say so. */
export const TEST_RESULT_LINE_CLASSES = "min-w-0 flex-1 truncate text-xs leading-5";

/** Toast a provider-remove failure. The control-plane write rate limit returns
 *  "rate limit exceeded ... retry after Ns"; surface it instead of failing
 *  silently (the remove looked like a no-op before). */
function showRemoveError(label: string, message?: string): void {
  const msg = message ?? "unknown error";
  toast.error(
    /rate limit/i.test(msg)
      ? `Too many changes too quickly. ${msg.replace(/^.*?rate limit/i, "Rate limit")}`
      : `Couldn't remove ${providerDisplayName(label)}: ${msg}`,
  );
}

// ---------------------------------------------------------------------------
// Site assist
// ---------------------------------------------------------------------------

const PROVIDERS_ASSIST_DEF = defineAssist({
  id: "settings-providers",
  title: "Accounts",
  coverage: {
    level: "partial",
    notes:
      "OAuth and subscription sign-in or sign-out is interactive in the browser. Turning an account off and back " +
      "on is the operator's control on the card; the assistant has no tool for it and must not claim otherwise. " +
      "The assistant can inspect status, " +
      "connect or remove API-key and custom providers, set provider and account order, and fix stale model lists.",
  },
  summary:
    "The Accounts & Pools page shows one flat, draggable list of connected accounts (direct and via CLIProxyAPI freely " +
    "interleaved) inside Default Pool, with a quiet Provider status link beside Update routing and one filter icon " +
    "when a pool has 6+ accounts across services. On a single-pool install, pool tabs, pool wording, Used by, and " +
    "uncustomised Advanced stay hidden behind a plain Add account button. With multiple pools, tabs switch pools, " +
    "+ New pool on the tab strip creates a pool by name and opens its tab, and each pool tab is its own editor: " +
    "Add account lists connected accounts not yet in the pool first (unpooled first, routers included) then Connect a " +
    "new account…, each row has Remove from this pool, Used by lists projects and API keys using the pool, and one " +
    "collapsed Advanced section holds rename, routing strategy, placement, capability switches, and delete. Any newly " +
    "synced router account or held-out account not yet in a pool also appears in an unpooled notice with a pool picker " +
    "and Add button (and is marked Not in any pool in Add account) so nothing routes to it until placed. Each row " +
    "shows essentials only: service logo, name, concise tag, abnormal status pill (Off, Signed out, Cooling, Router " +
    "unreachable, Finish setup, Not serving, or Disabled in CLIProxyAPI), a limit reset mark when the provider gave the " +
    "account one (green when it can be used now), billing chip, and weekly usage bar. Clicking " +
    "any row opens the floating two-column Account Detail modal with every action, inline rename, Usage, Limit resets, Used for " +
    "switches, Agent access, Billing, and facts. Connected routers appear in a compact Routers block at the top with " +
    "Open Management, Sync, and Settings (address, keys, unpinned pool toggle, and Disconnect).",
  skills: ["ui-providers"],
  panel: {
    autoOpen: true,
    title: "Accounts",
    placeholder: "Ask about your connected services…",
    greeting: "I can check which services are connected, what each is signed in as, and fix stale model lists.",
  },
  prompts: [
    {
      id: "check-providers",
      label: "Check my connected services",
      prompt:
        "Check which AI providers I have connected, which account each is signed in with, and " +
        "whether any need attention -- an expired sign-in, a cooldown, or a stale model list.",
    },
    {
      id: "models-look-stale",
      label: "My models look out of date",
      prompt:
        "My model list looks out of date after a sign-in or plan change. Flush the model and " +
        "provider caches and tell me whether that fixed it.",
    },
  ],
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type ProvidersSectionProps = {
  onProviderAdded?: () => void;
  embedded?: boolean;
  firstRun?: boolean;
  onAddDialogOpenChange?: (open: boolean) => void;
  /** Embedded on a surface of a card's own colour: its white cards would not show there, so they are rows between lines. */
  flat?: boolean;
};

/**
 * The Accounts page's header actions: routing.
 *
 * Routing is the question this page raises and cannot answer -- which of these
 * providers actually gets used, and when -- so rather than sending the
 * operator elsewhere to work it out, it hands the question to the assistant
 * already asked.
 */
export function ProvidersHeaderActions() {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <UpdateRoutingButton />
    </div>
  );
}

export function ProvidersSection({
  onProviderAdded,
  embedded = false,
  firstRun = false,
  onAddDialogOpenChange,
  flat = false,
}: ProvidersSectionProps = {}) {
  useAssistDefinition(PROVIDERS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [availableProviders, setAvailableProviders] = useState<ConnectableProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [removing, setRemoving] = useState<string | null>(null);
  // Per-provider in-flight MIGRATE (legacy env -> secure store), keyed by ProviderInfo.id.
  const [migrating, setMigrating] = useState<string | null>(null);
  // The env row whose Migrate is asking the data terms question first.
  const [migrateAsk, setMigrateAsk] = useState<ProviderInfo | null>(null);
  // The Add an account dialog: open, and what it opens on (the chooser, a card's
  // connect step with a reconnect's account and why, or an account's last step).
  const [addOpen, setAddOpen] = useState(false);
  const [addOpening, setAddOpening] = useState<AddAccountOpening>({ step: "choose" });
  useEffect(() => {
    onAddDialogOpenChange?.(addOpen);
  }, [addOpen, onAddDialogOpenChange]);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [detailProviderId, setDetailProviderId] = useState<string | null>(null);
  const [detailFocusSection, setDetailFocusSection] = useState<"used-for" | undefined>(undefined);
  // Per-account cooldowns (keyed by profileId == ProviderInfo.id), polled from
  // the cheap cooldowns.list RPC.
  const cooldowns = useProviderCooldowns();
  // One clock for every meter on this page, minute-granular. Without it the
  // countdown is computed once at render and then quietly ages -- which is the
  // whole of the operator's "so they update naturally".
  const nowMs = useMinuteNow();
  const { data: providerHealth } = useProviderHealth();
  const accountIssues = useMemo(
    () => Object.fromEntries((providerHealth?.issues ?? []).map((issue) => [issue.profileId, issue])),
    [providerHealth?.issues],
  );
  const [clearingCooldown, setClearingCooldown] = useState<string | null>(null);
  const [routerHolds, setRouterHolds] = useState<Record<string, CooldownRouterHold>>({});
  // Operator disable (canon availability, rulings 19/21): durable intent on the
  // ACCOUNT row, deliberately NOT a failure state. `disablingAccount` is the
  // in-flight write.
  const [disablingAccount, setDisablingAccount] = useState<string | null>(null);
  const [switchingProvider, setSwitchingProvider] = useState<string | null>(null);
  // A refresh-time auth issue means the stored sign-in can no longer refresh
  // itself. Router health is the provider-agnostic authority; usage remains a
  // compatibility source for providers whose usage reader already surfaced it.
  // Transient refresh failures retain last-good data and stay retryable.
  const { data: providerUsage } = useProviderUsage();
  const harnessManagerSource = useHarnessManagerSource();
  const [harnessSignIns, setHarnessSignIns] = useState<MachineSignInRecord[]>([]);
  const [harnessQuotaByKey, setHarnessQuotaByKey] = useState<Record<string, MachineQuotaSnapshot>>({});
  const [reauthingSignInId, setReauthingSignInId] = useState<string | null>(null);
  const [confirmingSignInId, setConfirmingSignInId] = useState<string | null>(null);
  const [refreshingSignInId, setRefreshingSignInId] = useState<string | null>(null);
  const [confirmSignInErrors, setConfirmSignInErrors] = useState<Record<string, SignInConfirmRefusal>>({});
  const [harnessPoolUsages, setHarnessPoolUsages] = useState<PoolUsedByHarnessRef[]>([]);
  const [harnessesWithoutPool, setHarnessesWithoutPool] = useState<HarnessWithoutPool[]>([]);
  const [harnessPoolUsagesState, setHarnessPoolUsagesState] = useState<
    "idle" | "loading" | "loaded" | "error"
  >("idle");
  const harnessPoolUsagesLoadedRef = useRef(false);
  const signedOutAccounts = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const snap of providerUsage?.providers ?? []) {
      if (snap.profileId && providerUsageIndicatesSignedOut(snap)) {
        map[snap.profileId] = true;
      }
    }
    for (const issue of Object.values(accountIssues)) {
      if (providerHealthIndicatesSignedOut(issue)) {
        map[issue.profileId] = true;
      }
    }
    for (const p of providers) {
      if (p.routerSignInFailed === true && !p.routerDown) {
        map[p.id] = true;
      }
    }
    return map;
  }, [accountIssues, providerUsage, providers]);

  // Unified Account Pools (`pools.*`) and shared Routing Profiles for Pool Settings.
  const {
    pools,
    defaultPoolId,
    unpooledProfileIds = [],
    supported: poolsSupported,
    reload: reloadPools,
    setPools,
    setUnpooledProfileIds,
  } = useAccountPools();
  const { profiles: routingProfiles } = useRoutingProfiles();
  const [activePoolId, setActivePoolId] = useState<string>(() => {
    try {
      return new URLSearchParams(window.location.search).get("pool") || "default";
    } catch {
      return "default";
    }
  });
  const activePoolIdRef = useRef(activePoolId);
  activePoolIdRef.current = activePoolId;
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [createPoolOpen, setCreatePoolOpen] = useState(false);
  const [savingPool, setSavingPool] = useState(false);
  const [conflictsByPool, setConflictsByPool] = useState<Record<string, PoolConflictState>>({});
  const [repairErrorsByPool, setRepairErrorsByPool] = useState<Record<string, string>>({});
  // D-1207: the one ask when an account leaves a pool (Remove, or a pool delete that would leave accounts in
  // no pool), and what happened when it stopped part way.
  const [membershipAsk, setMembershipAsk] = useState<PoolMembershipAsk | null>(null);
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [membershipNote, setMembershipNote] = useState<string | null>(null);
  const projectCtx = useProjectOptional();

  const inRouter = useInRouterContext();

  const adoptPoolRow = useCallback(
    (row: AccountPool) => {
      setPools((prev) => {
        const exists = prev.some((pool) => pool.id === row.id);
        const next = exists ? prev.map((pool) => (pool.id === row.id ? row : pool)) : [...prev, row];
        return [...next].sort((a, b) => (a.isDefault === b.isDefault ? 0 : a.isDefault ? -1 : 1));
      });
    },
    [setPools],
  );

  const clearPoolConflict = useCallback((poolId: string) => {
    setConflictsByPool((prev) => {
      if (!(poolId in prev)) return prev;
      const next = { ...prev };
      delete next[poolId];
      return next;
    });
  }, []);

  const updatePoolConflictAfterPartialRedo = useCallback(
    (currentPool: AccountPool, remainingAttempts: PoolAttemptedEdit[]) => {
      setConflictsByPool((prev) => {
        const existing = prev[currentPool.id];
        if (!existing) return prev;
        if (remainingAttempts.length === 0) {
          const next = { ...prev };
          delete next[currentPool.id];
          return next;
        }
        return {
          ...prev,
          [currentPool.id]: {
            ...existing,
            attempt: remainingAttempts[0],
            attempts: remainingAttempts,
          },
        };
      });
    },
    [],
  );

  const handlePoolConflictError = useCallback(
    (
      err: PoolConflictError,
      beforePool: AccountPool,
      attempts: PoolAttemptedEdit[],
      opts?: { replaceExisting?: boolean },
    ) => {
      const normalizedAttempts = attempts.length > 0 ? attempts : [];
      if (err.pool && err.pool.id === beforePool.id && normalizedAttempts.length > 0) {
        const freshPool = err.pool;
        adoptPoolRow(freshPool);
        setConflictsByPool((prev) => {
          const existing = !opts?.replaceExisting ? prev[freshPool.id] : undefined;
          const mergedAttempts = existing
            ? [...conflictAttempts(existing), ...normalizedAttempts]
            : normalizedAttempts;
          return {
            ...prev,
            [freshPool.id]: {
              poolId: freshPool.id,
              beforePool,
              freshPool,
              ...(existing
                ? {
                    earlierRefusals: [
                      ...(existing.earlierRefusals ?? []),
                      { beforePool: existing.beforePool, freshPool: existing.freshPool },
                    ],
                  }
                : {}),
              attempt: mergedAttempts[0],
              attempts: mergedAttempts,
              serverMessage: err.message,
            },
          };
        });
        const switchedToPool =
          normalizedAttempts.some((a) => a.kind === "add-account" && a.fromUnpooled) &&
          freshPool.id !== activePoolIdRef.current;
        if (switchedToPool) {
          setActivePoolId(freshPool.id);
          setAccountFilter("all");
        } else if (freshPool.id !== activePoolIdRef.current) {
          const summary = describeUnsavedAttempts(normalizedAttempts, freshPool.name, {
            profiles: routingProfiles ?? [],
          });
          toast.error(
            summary
              ? `Someone else changed ${freshPool.name} before your changes saved (${summary}). Open ${freshPool.name} to review.`
              : `Someone else changed ${freshPool.name} before your changes saved. Open ${freshPool.name} to review.`,
          );
        }
      } else {
        // Restore the pre-optimistic pool row so an optimistic reorder never sticks if reload fails.
        adoptPoolRow(beforePool);
        if (normalizedAttempts.length > 0) {
          const summary = describeUnsavedAttempts(normalizedAttempts, beforePool.name, {
            profiles: routingProfiles ?? [],
          });
          toast.error(`${err.message} (${summary})`);
        } else {
          toast.error(err.message);
        }
        void reloadPools();
      }
    },
    [adoptPoolRow, reloadPools, routingProfiles],
  );

  const signInForQueue = useCallback(
    (profileId: string): PoolHarnessSignInRefView | undefined => {
      const record = harnessSignIns.find((entry) => entry.profileId === profileId);
      if (!record) return undefined;
      const provider = record.harness === "antigravity" ? "google-antigravity" : record.harness;
      return {
        profileId,
        provider,
        nodeId: record.nodeId ?? "",
        ...(record.home ? { home: record.home } : {}),
        status: record.signedIn ? "signed-in" : "expired",
        available: record.signedIn,
      };
    },
    [harnessSignIns],
  );

  const queueFormatContext = useMemo(
    () => ({ profiles: routingProfiles ?? [] }),
    [routingProfiles],
  );

  const handleQueueAccountAdded = useCallback(
    (accountId: string) => {
      setUnpooledProfileIds((prev) => prev.filter((id) => id !== accountId));
    },
    [setUnpooledProfileIds],
  );

  const {
    pendingPoolsById,
    pendingAddedAccountIds,
    busyByPool,
    redoingByPool,
    getEffectivePool,
    enqueueEdit,
    enqueueAllowedHarnesses,
    redoConflict,
    waitForPoolQueue,
  } = usePoolSaveQueue({
    gw,
    formatContext: queueFormatContext,
    signInFor: signInForQueue,
    adoptPoolRow,
    onAccountAdded: handleQueueAccountAdded,
    clearPoolConflict,
    updatePoolConflictAfterPartialRedo,
    handlePoolConflictError,
    onSuccess: (message) => toast.success(message),
    onInfo: (message) => toast.info(message),
    onError: (message) => toast.error(message),
  });

  const effectivePools = useMemo(
    () =>
      Object.keys(pendingPoolsById).length === 0
        ? pools
        : pools.map((pool) => pendingPoolsById[pool.id] ?? pool),
    [pools, pendingPoolsById],
  );

  const machineSignInIds = useMemo(
    () => new Set(providers.filter((row) => isMachineSignIn(row)).map((row) => row.id)),
    [providers],
  );
  const retiredAccountIds = useMemo(
    () => new Set(providers.filter((row) => row.extensionRetired === true).map((row) => row.id)),
    [providers],
  );
  // Computers' own sign-ins (`type: "machine"`) are managed in Admin > Harnesses > Machines, never in pools;
  // retired accounts stay visible so the operator can remove them, but never count toward a pool's active count.
  const displayPools = useMemo(() => {
    if (machineSignInIds.size === 0 && retiredAccountIds.size === 0) return effectivePools;
    return effectivePools.map((pool) => {
      const filteredOrder =
        machineSignInIds.size === 0
          ? pool.accountOrder
          : pool.accountOrder.filter((id) => !machineSignInIds.has(id));
      const removedMachines = pool.accountOrder.length - filteredOrder.length;
      const retiredInPool =
        retiredAccountIds.size === 0
          ? 0
          : filteredOrder.filter((id) => retiredAccountIds.has(id)).length;
      if (removedMachines === 0 && retiredInPool === 0) return pool;
      return {
        ...pool,
        accountOrder: filteredOrder,
        accountCount: Math.max(0, pool.accountCount - removedMachines - retiredInPool),
      };
    });
  }, [effectivePools, machineSignInIds, retiredAccountIds]);

  // Active pool falls back to defaultPoolId if a deleted or unknown id was selected.
  const activePool = useMemo(
    () =>
      displayPools.find((pool) => pool.id === activePoolId) ??
      displayPools.find((pool) => pool.id === defaultPoolId) ??
      displayPools[0],
    [displayPools, activePoolId, defaultPoolId],
  );
  const activeSavedPool = useMemo(
    () => (activePool ? pools.find((pool) => pool.id === activePool.id) ?? activePool : undefined),
    [pools, activePool],
  );
  const activeConflict = activePool ? (conflictsByPool[activePool.id] ?? null) : null;
  const activeRepairError = activePool ? (repairErrorsByPool[activePool.id] ?? null) : null;
  const activePoolBusy = Boolean(activePool && busyByPool[activePool.id]);
  const activePoolRedoing = Boolean(activePool && redoingByPool[activePool.id]);

  // Live plain model API keys bound to pools, so the open pool shows its bound keys
  // and the Delete pool confirmation names which keys will become blocked.
  const [liveBoundKeys, setLiveBoundKeys] = useState<ApiKeyRecord[]>([]);
  const loadBoundKeys = useCallback(async () => {
    try {
      const res = await gw.request("apikeys.list", {});
      if (!res.ok || !res.payload) return;
      const list = Array.isArray((res.payload as { keys?: unknown }).keys)
        ? ((res.payload as { keys: ApiKeyRecord[] }).keys)
        : [];
      setLiveBoundKeys(
        list.filter((k) => keyStatus(k) === "active" && isPlainCompletionsKey(k) && Boolean(k.poolId)),
      );
    } catch {
      /* ignore if apikeys.list is unavailable; PoolBoundKeysSection still falls back to apiKeyCount */
    }
  }, [gw]);

  useEffect(() => {
    if (embedded) return;
    void loadBoundKeys();
    return gw.on("apikeys.changed", () => {
      void loadBoundKeys();
      void reloadPools();
    });
  }, [embedded, gw, loadBoundKeys, reloadPools]);

  const activePoolBoundKeys = useMemo(
    () => (activePool ? liveBoundKeys.filter((k) => k.poolId === activePool.id) : []),
    [activePool, liveBoundKeys],
  );

  // Reset filter when switching pools so the user never lands on an empty filtered slice.
  const selectPool = useCallback((poolId: string) => {
    setActivePoolId(poolId);
    setAccountFilter("all");
  }, []);

  // Legacy fallback ordering when `pools.*` is unavailable.
  const routingApi = useRoutingApi();
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  const [accountOrder, setAccountOrder] = useState<Record<string, string[]>>({});

  // What each stored account is used for, kind by kind: the runtime's answer
  // (providers.usedFor), read with the accounts and drawn as it comes.
  const [usedFor, setUsedFor] = useState<Record<string, UsedForAnswer>>({});
  // Per-provider listed models for the per-model billing override drawer (fetched only when a configurable connection is present).
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, OwnerBillingModelItem[]>>({});
  // An account a link named (`?account=<id>`) or the top line's Show: its window opens on Used for and the row comes into view.
  const [focusAccount, setFocusAccount] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get("account");
    } catch {
      return null;
    }
  });
  const purposes = useModelPurposes();

  const fetchGenRef = useRef(0);
  const fetchProviders = useCallback(async () => {
    const gen = ++fetchGenRef.current;
    try {
      // Fetch accounts, config, active connectable providers and provider order
      // in one parallel round-trip so the list paints immediately in its saved
      // order without blocking on N per-account `providers.usedFor` calls or `models.list`.
      const [statusRes, configRes, routingTable, availableRes] = await Promise.all([
        gw.request("onboard.status", {}),
        gw.request("config.get", {}),
        routingApi.getTable().catch(() => null),
        gw.request("providers.available", {}).catch(() => null),
      ]);
      // A transient failed status read is not evidence that every provider was
      // removed. Retain the last complete snapshot until an authoritative read
      // succeeds, otherwise a short gateway/cache race collapses the whole list.
      if (!statusRes.ok || gen !== fetchGenRef.current) return;
      const availableRows =
        availableRes?.ok && availableRes.payload
          ? parseConnectableProviders(availableRes.payload)
          : [];
      if (availableRes?.ok) {
        setAvailableProviders(availableRows);
      }
      const statusPayload = statusRes.payload as {
        providers?: ProviderInfo[];
        accountOrder?: Record<string, string[]>;
      };
      const list = (statusPayload.providers ?? []).map((row) => {
        const {
          catalogueAccount,
          catalogueLinks,
          catalogueKinds,
          lastSignIn: rawLastSignIn,
          machineSignIn: rawMachine,
          agentUse: rawAgentUse,
          uses: rawUses,
          training: rawTraining,
          ownerBilling: rawOwnerBilling,
          via: rawVia,
          billing: rawBilling,
          billingPhrase: rawBillingPhrase,
          extensionStatus: rawExtensionStatus,
          missingExtensionHint: rawMissingHint,
          extensionRetired: rawExtensionRetired,
          keyNeverUsed: rawKeyNeverUsed,
          headerChipMode: rawHeaderChipMode,
          providerDisplay: rawProviderDisplay,
          endpointLocation: rawEndpointLocation,
          ...rest
        } = row;
        const via = parseVirtualVia(rawVia);
        const billingPhrase = billingPhraseFromWire(rawBillingPhrase ?? rawBilling);
        const machineSignIn = parseMachineSignInRow(rawMachine);
        const agentUse = parseAgentUse(rawAgentUse);
        const uses = parseAccountUses(rawUses, rawAgentUse);
        const training = parseAccountTraining(rawTraining);
        const ownerBilling = parseOwnerBillingView(rawOwnerBilling);
        const notes = parseAccountNotes(catalogueAccount);
        const links = parseProviderLinks(catalogueLinks);
        const kinds = parseProviderOfferKinds(catalogueKinds);
        const lastSignIn = parseLastSignIn(rawLastSignIn);
        const extensionStatus = extensionStatusFromWire(rawExtensionStatus);
        const missingExtensionHint =
          typeof rawMissingHint === "string" && rawMissingHint.trim() ? rawMissingHint.trim() : undefined;
        const extensionRetired = rawExtensionRetired === true;
        const headerChipMode = headerChipModeFromWire(rawHeaderChipMode);
        const providerDisplay = parseProviderUiMeta(rawProviderDisplay);
        const endpointLocation =
          typeof rawEndpointLocation === "string" && rawEndpointLocation.trim()
            ? rawEndpointLocation.trim()
            : undefined;
        // The card's kind comes from its own credential: two accounts of one
        // provider (an API key and a Claude Max sign-in) say different things.
        // A stored account carries the runtime's answer; a row it has none for
        // (an environment key, a keyless endpoint) is read from its evidence.
        const accountKind = isAccountKind(row.accountKind) ? row.accountKind : accountKindFor(row as AccountKindEvidence);
        return {
          ...rest,
          ...(notes ? { catalogueAccount: notes } : {}),
          ...(links ? { catalogueLinks: links } : {}),
          ...(kinds.length > 0 ? { catalogueKinds: kinds } : {}),
          ...(accountKind ? { accountKind } : {}),
          ...(lastSignIn ? { lastSignIn } : {}),
          ...(machineSignIn ? { machineSignIn } : {}),
          ...(agentUse ? { agentUse } : {}),
          ...(uses ? { uses } : {}),
          ...(training ? { training } : {}),
          ...(ownerBilling ? { ownerBilling } : {}),
          ...(via ? { via } : {}),
          ...(billingPhrase ? { billingPhrase } : {}),
          ...(extensionStatus ? { extensionStatus } : {}),
          ...(missingExtensionHint ? { missingExtensionHint } : {}),
          ...(extensionRetired ? { extensionRetired: true } : {}),
          ...(rawKeyNeverUsed === true ? { keyNeverUsed: true } : {}),
          ...(headerChipMode ? { headerChipMode } : {}),
          ...(providerDisplay ? { providerDisplay } : {}),
          ...(endpointLocation ? { endpointLocation } : {}),
        };
      });
      const statusAccountOrder = statusPayload.accountOrder ?? {};

      // Detect custom models.providers entries not in onboard.status.
      // Driven strictly by active manifest keyless flags (Slice 6B) instead of
      // hardcoded curated provider IDs.
      if (configRes.ok) {
        const cfg = (configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }).config;
        const customProviders = cfg?.models?.providers ?? {};
        const known = new Set(list.map((p) => p.provider));
        const keylessProviderIds =
          availableRows.length > 0 ? keylessProviderIdsFromAvailable(availableRows) : undefined;
        const availableNonKeylessIds = new Set(
          availableRows
            .filter((row) => !row.catalogWithoutAuth)
            .map((row) => row.id.toLowerCase()),
        );
        for (const [id, entry] of Object.entries(customProviders)) {
          if (!known.has(id) && entry && typeof entry === "object") {
            if (availableNonKeylessIds.has(id.toLowerCase())) continue;
            if (!configEntryRunsWithoutKey(id, entry, keylessProviderIds)) continue;
            const endpointLocation = endpointLocationFromConfigEntry(id, entry);
            const row = {
              provider: id,
              source: "env" as const,
              type: "api_key",
              keyless: true as const,
              ...(endpointLocation ? { endpointLocation } : {}),
            };
            const accountKind = accountKindFor(row);
            list.push({ ...row, preview: "", id: `${id}:config`, ...(accountKind ? { accountKind } : {}) });
          }
        }
      }

      // Once a provider is on the store (has an auth-profile row), suppress its
      // legacy env row: a migrated provider shows ONE store-backed card, not a
      // stale env card beside it (the env var can linger in process.env after a
      // MIGRATE until the next restart).
      const profileProviders = new Set(
        list.filter((p) => p.source === "profile").map((p) => p.provider),
      );
      const deduped = list.filter(
        (p) => !(p.source === "env" && profileProviders.has(p.canonicalProvider ?? p.provider)),
      );

      // Paint the accounts and saved order right away; `providers.usedFor` and
      // `models.list` stream in right behind without holding the page blank.
      setProviders(deduped);
      setAccountOrder(statusAccountOrder);
      if (routingTable) setProviderOrder(routingTable.providerOrder ?? []);
      setLoading(false);

      // What each stored account is used for, plus listed models for per-model
      // billing overrides. A failed read leaves that account's panel out rather
      // than drawing a guess.
      const profileIds = deduped
        .filter((row) => row.source === "profile" && !isMachineSignIn(row) && row.extensionRetired !== true)
        .map((row) => row.id);
      const usedForTask = Promise.all(profileIds.map((id) => readUsedFor(gw, id).catch(() => undefined))).then((answers) => {
        if (gen !== fetchGenRef.current) return;
        const nextUsedFor: Record<string, UsedForAnswer> = {};
        for (const answer of answers) {
          if (answer) nextUsedFor[answer.profileId] = answer;
        }
        setUsedFor(nextUsedFor);
      });
      const modelsTask = deduped.some((row) => row.ownerBilling)
        ? gw
            .request("models.list", {})
            .then((modelsRes) => {
              if (gen !== fetchGenRef.current) return;
              if (modelsRes.ok && modelsRes.payload) {
                const rawModels = (modelsRes.payload as { models?: Array<{ provider?: string; id?: string; name?: string }> }).models ?? [];
                const grouped: Record<string, OwnerBillingModelItem[]> = {};
                for (const m of rawModels) {
                  if (typeof m.provider !== "string" || typeof m.id !== "string") continue;
                  const bucket = (grouped[m.provider] ??= []);
                  bucket.push({ id: m.id, name: typeof m.name === "string" && m.name.trim() ? m.name : m.id });
                }
                setModelsByProvider(grouped);
              }
            })
            .catch(() => {
              // Model list unavailable: per-model overrides still list any stored overrides.
            })
        : Promise.resolve();
      const signInsTask = !embedded
        ? Promise.all([
            gw.request("harnesses.signIns.list", {}).catch(() => null),
            gw.request("harnesses.quota.get", { harness: "antigravity" }).catch(() => null),
          ]).then(([signInsRes, quotaRes]) => {
            if (gen !== fetchGenRef.current) return;
            if (signInsRes?.ok && signInsRes.payload) {
              const list = (signInsRes.payload as Partial<HarnessesSignInsListResponse>).signIns;
              if (Array.isArray(list)) setHarnessSignIns(list);
            }
            if (quotaRes?.ok && quotaRes.payload) {
              const machines = (quotaRes.payload as Partial<HarnessesQuotaResponse>).machines;
              if (Array.isArray(machines)) {
                const nextQuota: Record<string, MachineQuotaSnapshot> = {};
                for (const entry of machines) {
                  if (!entry?.nodeId || !entry.quota) continue;
                  if (entry.storeId) nextQuota[`${entry.nodeId}:${entry.storeId}`] = entry.quota;
                  if (!nextQuota[entry.nodeId]) nextQuota[entry.nodeId] = entry.quota;
                }
                setHarnessQuotaByKey(nextQuota);
              }
            }
          })
        : Promise.resolve();
      await Promise.all([usedForTask, modelsTask, signInsTask]);
    } finally {
      if (gen === fetchGenRef.current) setLoading(false);
    }
  }, [embedded, gw, routingApi]);

  // Provider connection, cache flush and discovery completion can each emit a
  // catalogue change for one add operation. Serialise those reads and collapse
  // anything that arrives mid-request into one trailing refresh. The existing
  // rows stay mounted throughout; the skeleton is only for the first load.
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  const loadPendingRef = useRef(false);
  const loadProviders = useCallback((): Promise<void> => {
    if (loadInFlightRef.current) {
      loadPendingRef.current = true;
      return loadInFlightRef.current;
    }

    const run = async () => {
      do {
        loadPendingRef.current = false;
        try {
          await fetchProviders();
        } catch {
          // Keep the last good snapshot. A later event or reconnect retries it.
        }
      } while (loadPendingRef.current);
    };

    const promise = run().finally(() => {
      loadInFlightRef.current = null;
      setLoading(false);
    });
    loadInFlightRef.current = promise;
    return promise;
  }, [fetchProviders]);

  // Split connected router infrastructure rows (`cliproxy:default`, shown in the
  // compact Routers block at the top) from actual routable accounts in pools, and
  // keep computers' own sign-ins (`type: "machine"`) out of Accounts & Pools.
  const routerConnections = useMemo(
    () => providers.filter((row) => isRouterConnectionRow(row)),
    [providers],
  );
  const accountEntries = useMemo(
    () => providers.filter((row) => !isRouterConnectionRow(row) && !isMachineSignIn(row)),
    [providers],
  );
  const hasManagedProviders = accountEntries.length > 0 || routerConnections.length > 0;
  const showFirstProviderCard = !hasManagedProviders || (firstRun && accountEntries.length === 0);

  // Flat draggable priority list for the active pool: direct and `via CLIProxyAPI`
  // accounts freely interleaved, with zero forced provider/router group locks.
  const orderedProviders = useMemo(
    // A runtime without `pools.*` has no pools: every account shows, as before pools existed.
    () => orderAccountsForPool(accountEntries, activePool, providerOrder, accountOrder, { onlyListed: poolsSupported }),
    [accountEntries, activePool, poolsSupported, providerOrder, accountOrder],
  );
  // Router connections render in RoutersConnectionBlock above, so `orderedProviders` holds only
  // non-router accounts. A pool that contains a connected router is not empty.
  const activePoolHasRouter = useMemo(
    () => Boolean(activePool && routerConnections.some((router) => activePool.accountOrder.includes(router.id))),
    [activePool, routerConnections],
  );

  // Filtered view for display only — underlying flat priority order stays intact.
  const visibleProviders = useMemo(
    () => filterPoolAccounts(orderedProviders, accountFilter),
    [orderedProviders, accountFilter],
  );

  const providerById = useMemo(
    () => new Map(providers.map((row) => [row.id, row])),
    [providers],
  );

  const routerNameFor = useCallback(
    (row: ProviderInfo): string | undefined => {
      if (row.via?.label) return row.via.label;
      if (row.via?.connectionProfileId) {
        const owner = providerById.get(row.via.connectionProfileId);
        if (owner) return accountName(owner);
      }
      return undefined;
    },
    [providerById],
  );

  const membershipAccount = useCallback(
    (id: string, routerCopy?: boolean): PoolMembershipAccount => {
      const row = providerById.get(id);
      const routerName = row ? routerNameFor(row) : undefined;
      return {
        id,
        name: row ? accountName(row) : id,
        ...(routerCopy || row?.via ? { routerCopy: true } : {}),
        ...(routerName ? { routerName } : {}),
      };
    },
    [providerById, routerNameFor],
  );

  /** "Remove from <pool>" on a row or inside its details window: fetches live pools first, then asks once. */
  const openRemoveAsk = useCallback(
    (profileId: string) => {
      if (!activePool) return;
      const currentPool = { id: activePool.id, name: activePool.name };
      setMembershipNote(null);
      void (async () => {
        let livePools = pools;
        if (poolsSupported) {
          try {
            const listed = await listAccountPools(gw);
            if (listed.supported) {
              livePools = listed.pools;
              setPools(listed.pools);
            }
          } catch {
            // Fall back to current pool state; pools.removeAccount still reads routing.db live on confirm.
          }
        }
        setMembershipAsk({
          kind: "remove",
          account: membershipAccount(profileId),
          pool: currentPool,
          otherPools: livePools
            .filter((pool) => pool.id !== currentPool.id && pool.accountOrder.includes(profileId))
            .map((pool) => ({ id: pool.id, name: pool.name })),
        });
      })();
    },
    [activePool, pools, poolsSupported, gw, setPools, membershipAccount],
  );

  /**
   * Every profile id that disconnecting `profileId` removes (T-1208 P2-2 & P3-3):
   * - for a router connection: the connection itself plus its synced virtual copies (`via.connectionProfileId`);
   * - for a `:config` row (`providers.delete`): the `:config` row plus every stored and derived profile of that provider.
   */
  const disconnectTargetProfileIds = useCallback(
    (profileId: string): Set<string> => {
      const ids = new Set<string>([profileId]);
      const target = providerById.get(profileId);
      if (profileId.endsWith(":config") && target) {
        const prov = target.provider;
        const canon = target.canonicalProvider;
        if (canon) ids.add(`${canon}:config`);
        for (const entry of providers) {
          if (!entry.via && (entry.provider === prov || (canon && entry.canonicalProvider === canon))) {
            ids.add(entry.id);
          }
        }
      }
      // Include any synced virtual accounts derived from any connection profile in `ids`.
      for (const entry of providers) {
        if (entry.via?.connectionProfileId && ids.has(entry.via.connectionProfileId)) {
          ids.add(entry.id);
        }
      }
      return ids;
    },
    [providerById, providers],
  );

  /** Full "Disconnect" from the details window: reads live pools from the server and asks once naming every pool. */
  const openDisconnectAsk = useCallback(
    (profileId: string) => {
      setMembershipNote(null);
      const affectedIds = disconnectTargetProfileIds(profileId);
      void (async () => {
        let livePools: AccountPoolRef[] = [];
        try {
          const listed = await listAccountPools(gw);
          if (listed.supported) {
            setPools(listed.pools);
            livePools = listed.pools
              .filter((pool) => pool.accountOrder.some((id) => affectedIds.has(id)))
              .map((pool) => ({ id: pool.id, name: pool.name }));
          }
        } catch {
          if (poolsSupported) {
            livePools = pools
              .filter((pool) => pool.accountOrder.some((id) => affectedIds.has(id)))
              .map((pool) => ({ id: pool.id, name: pool.name }));
          }
        }
        setMembershipAsk({
          kind: "disconnect",
          account: membershipAccount(profileId),
          pools: livePools,
        });
      })();
    },
    [gw, setPools, poolsSupported, pools, membershipAccount, disconnectTargetProfileIds],
  );

  // Uniform billing phrase for every account row, derived strictly from the runtime's
  // Used for answer (or onboard.status paidExtra / billingPhrase fallback before usedFor loads).
  const billingPhraseForAccount = useCallback((row: ProviderInfo): BillingPhrase | undefined => {
    // How it bills follows from an answer nobody has given yet.
    if (planUnanswered(row, usedFor[row.id])) return undefined;
    const rows = usedFor[row.id]?.rows ?? [];
    if (rows.length > 0) {
      const hasPerModelPayPerUse = Object.values(row.ownerBilling?.models ?? {}).some(
        (entry) => entry.mode === "pay_per_use",
      );
      if (rows.some((use) => use.phrase === "pay_per_use") || hasPerModelPayPerUse) return "pay_per_use";
      if (rows.some((use) => use.phrase === "plan_can_cost_extra")) return "plan_can_cost_extra";
      if (rows.every((use) => use.phrase === "in_your_plan")) return "in_your_plan";
      if (rows.every((use) => use.phrase === "included")) return "included";
      if (rows.every((use) => use.phrase === "free")) return "free";
      return rows[0]?.phrase;
    }
    if (row.billingPhrase) return row.billingPhrase;
    if (row.paidExtra) return "plan_can_cost_extra";
    if (row.machineSignIn) return "in_your_plan";
    return undefined;
  }, [usedFor]);

  const quickAddProviders = useMemo(
    () => quickAddProvidersFromAvailable(availableProviders),
    [availableProviders],
  );
  const activeProviderDefs = useMemo(
    () => providerDefs(availableProviders),
    [availableProviders],
  );

  // Disambiguated names for lines that name accounts ("D1 (Claude)" when two accounts share "D1").
  const disambiguatedAccountNames = useMemo(
    () => accountPageNames(providers),
    [providers],
  );
  const nameOfAccount = useCallback(
    (profileId: string): string | undefined => disambiguatedAccountNames[profileId],
    [disambiguatedAccountNames],
  );

  const accountRows: RoutingRow[] = visibleProviders.map((row) => {
    const machine = row.machineSignIn;
    const machineUsage = machine
      ? machineSignInUsage(providerUsage?.providers, { profileId: row.id, nodeId: machine.nodeId })
      : undefined;
    const usageObs = usagePlanObservationForRow(row, providerUsage?.providers);
    const machineComputer = machine ? computerOf(machine, machineUsage) : undefined;
    const name = disambiguatedAccountNames[row.id] ?? accountName(row);
    const tag = accountRowTag(row, {
      routerLabel: routerNameFor(row),
      usagePlan: machine ? machineUsage?.plan : usageObs.plan,
      usagePlanObservedAt: machine ? (machine.planAt ?? machineUsage?.planObservedAt) : usageObs.observedAt,
      machineComputer,
    });
    const accountKind = row.accountKind && !planUnanswered(row, usedFor[row.id]) ? row.accountKind : undefined;
    const account = accountKind ? tag : accountRowSubline(name, tag);
    const surfaceClassName = row.providerSwitchedOff
      ? GROUP_SWITCHED_OFF_ROW_CLASSES
      : row.extensionStatus === "extension_not_installed" || isAccountNotUsedInArc(row.uses)
        ? UNAVAILABLE_CONFIG_ROW_CLASSES
        : undefined;
    return {
      id: row.id,
      place: "routable" as const,
      name,
      provider: accountServiceLogoId(row),
      ...(account ? { account } : {}),
      accountWraps: true,
      ...(accountKind ? { accountKind } : {}),
      ...(row.migratable ? { note: "Legacy env key" } : {}),
      ...(surfaceClassName ? { surfaceClassName } : {}),
      ...(poolsSupported && activePool
        ? { menuItems: [{ label: `Remove from ${activePool.name}`, onSelect: () => openRemoveAsk(row.id) }] }
        : {}),
    };
  });

  // Flat drag-and-drop move: saves directly to the active pool via the shared
  // per-pool save queue (`pools.update`), with graceful fallback to legacy
  // providerOrder + accountOrder when `pools.*` is not present on the runtime.
  const [movingAccount, setMovingAccount] = useState(false);
  const handleListMove = useCallback(
    async (move: RoutingMove) => {
      if (poolsSupported && activeSavedPool?.revision === null) {
        toast.error(`${activeSavedPool.name} needs repair before saving.`);
        return;
      }
      const visibleIds = visibleProviders.map((row) => row.id);
      const fromRow = visibleProviders[move.from.index];
      const toRow = visibleProviders[move.to.index];
      if (!fromRow || !toRow || fromRow.id === toRow.id) return;

      const fullIds = orderedProviders.map((row) => row.id);
      const fullFrom = fullIds.indexOf(fromRow.id);
      const fullTo = fullIds.indexOf(toRow.id);
      const nextIds =
        visibleIds.length === fullIds.length
          ? reorderFlatIds(fullIds, move.from.index, move.to.index)
          : reorderFlatIds(fullIds, fullFrom, fullTo);
      if (!nextIds) return;

      if (poolsSupported) {
        if (!activeSavedPool) return;
        const effectivePool = getEffectivePool(activeSavedPool.id) ?? activeSavedPool;
        const fullIdSet = new Set(fullIds);
        const hiddenIds = effectivePool.accountOrder.filter((id) => !fullIdSet.has(id));
        const attempt: PoolAttemptedEdit = {
          kind: "reorder",
          movedId: fromRow.id,
          movedLabel: disambiguatedAccountNames[fromRow.id] ?? accountName(fromRow),
          targetId: toRow.id,
          fromIndex: fullFrom >= 0 ? fullFrom : move.from.index,
          toIndex: fullTo >= 0 ? fullTo : move.to.index,
          ...(hiddenIds.length > 0 ? { hiddenIds } : {}),
        };
        enqueueEdit(activeSavedPool, attempt);
        return;
      }

      const targetPoolId = activePool?.id ?? defaultPoolId;
      setPools((prev) =>
        prev.map((pool) =>
          pool.id === targetPoolId
            ? { ...pool, accountOrder: nextIds, accountCount: nextIds.length }
            : pool,
        ),
      );

      setMovingAccount(true);
      try {
        const prevDerived = deriveLegacyOrderFromFlat(orderedProviders);
        const nextRows = nextIds
          .map((id) => providerById.get(id))
          .filter((row): row is ProviderInfo => Boolean(row));
        const derived = deriveLegacyOrderFromFlat(nextRows);
        setProviderOrder(derived.providerOrder);
        setAccountOrder(derived.accountOrder);

        const providerOrderChanged =
          prevDerived.providerOrder.length !== derived.providerOrder.length ||
          prevDerived.providerOrder.some((provider, idx) => provider !== derived.providerOrder[idx]);
        if (providerOrderChanged) {
          const table = await routingApi.getTable();
          await routingApi.setTable({ ...table, providerOrder: derived.providerOrder });
        }

        const changedAccountOrders = Object.entries(derived.accountOrder).filter(([provider, order]) => {
          if (order.length <= 1) return false;
          const prevOrder = prevDerived.accountOrder[provider] ?? [];
          return prevOrder.length !== order.length || prevOrder.some((id, idx) => id !== order[idx]);
        });
        if (changedAccountOrders.length > 0) {
          await Promise.all(
            changedAccountOrders.map(([provider, order]) =>
              gw.request("providers.setAccountOrder", { provider, order }),
            ),
          );
        }
        toast.success("Account order saved.");
      } catch (err) {
        toast.error(`Couldn't save that move: ${err instanceof Error ? err.message : String(err)}`);
        void reloadPools();
        void loadProviders();
      } finally {
        setMovingAccount(false);
      }
    },
    [
      visibleProviders,
      orderedProviders,
      activePool,
      activeSavedPool,
      defaultPoolId,
      poolsSupported,
      disambiguatedAccountNames,
      getEffectivePool,
      enqueueEdit,
      setPools,
      gw,
      providerById,
      routingApi,
      reloadPools,
      loadProviders,
    ],
  );

  const handleCreatePool = useCallback(
    async (name: string) => {
      setSavingPool(true);
      try {
        const created = await createAccountPool(gw, { name });
        adoptPoolRow(created);
        setActivePoolId(created.id);
        setAccountFilter("all");
        setCreatePoolOpen(false);
        toast.success(`Created ${created.name}.`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not create pool.");
      } finally {
        setSavingPool(false);
      }
    },
    [gw, adoptPoolRow],
  );

  // Lazy one-shot load of endpoint-routed harnesses' pool bindings for Used by when multi-pool is visible.
  const usedByHarnessesVisible =
    !embedded && hasManagedProviders && poolsSupported && displayPools.length > 1;
  const gatewayConnected = status === "connected";
  const harnessesPoolLoading =
    usedByHarnessesVisible &&
    gatewayConnected &&
    (harnessPoolUsagesState === "idle" || harnessPoolUsagesState === "loading");
  const harnessesPoolError = harnessPoolUsagesState === "error";
  useEffect(() => {
    if (!gatewayConnected) {
      harnessPoolUsagesLoadedRef.current = false;
      setHarnessPoolUsagesState("idle");
      return;
    }
    if (!usedByHarnessesVisible || harnessPoolUsagesLoadedRef.current) return;
    harnessPoolUsagesLoadedRef.current = true;
    setHarnessPoolUsagesState("loading");
    let cancelled = false;
    let settled = false;
    void Promise.all(
      ALWAYS_HARNESSES.map(
        async (
          harness,
        ): Promise<{ ref: PoolUsedByHarnessRef | null; withoutPool?: HarnessWithoutPool; failed: boolean }> => {
          try {
            const res = await gw.request(HARNESS_POOL_METHOD, { harness });
            if (!res?.ok) return { ref: null, failed: true };
            if (!res.payload) return { ref: null, failed: false };
            const view = res.payload as Partial<HarnessPoolView>;
            if (view.transportMode === "machine-signed-in") return { ref: null, failed: false };
            const fault = harnessSettingsFault(view);
            if (fault) {
              return { ref: null, withoutPool: { id: harness, label: harnessLabel(harness), fault }, failed: false };
            }
            if (view.poolUnreadable) {
              return { ref: null, failed: true };
            }
            const poolId =
              typeof view.poolId === "string" && view.poolId.trim()
                ? view.poolId.trim()
                : DEFAULT_POOL_ID;
            return {
              ref: {
                id: harness,
                label: harnessLabel(harness),
                poolId,
                detail: "Coding harness",
              },
              failed: false,
            };
          } catch {
            return { ref: null, failed: true };
          }
        },
      ),
    ).then((results) => {
      settled = true;
      if (cancelled) return;
      const refs = results
        .map((result) => result.ref)
        .filter((row): row is PoolUsedByHarnessRef => row !== null);
      const anyFailed = results.some((result) => result.failed);
      setHarnessPoolUsages(refs);
      setHarnessesWithoutPool(results.flatMap((result) => (result.withoutPool ? [result.withoutPool] : [])));
      setHarnessPoolUsagesState(anyFailed ? "error" : "loaded");
    });
    return () => {
      cancelled = true;
      if (!settled) {
        harnessPoolUsagesLoadedRef.current = false;
      }
    };
  }, [gatewayConnected, gw, usedByHarnessesVisible]);

  const nameOfSignIn = useCallback(
    (profileId: string): string | undefined => {
      const record = harnessSignIns.find((entry) => entry.profileId === profileId);
      if (record) return record.customName?.trim() || signInDefaultName(record);
      const ref =
        activePool?.harnessSignIns?.find((entry) => entry.profileId === profileId) ??
        (activeConflict ? [activeConflict, ...(activeConflict.earlierRefusals ?? [])] : [])
          .flatMap((rows) => [...(rows.freshPool.harnessSignIns ?? []), ...(rows.beforePool.harnessSignIns ?? [])])
          .find((entry) => entry.profileId === profileId);
      if (ref) return ref.home ? `~/${ref.home}` : ref.nodeId || ref.profileId;
      return undefined;
    },
    [
      harnessSignIns,
      activePool?.harnessSignIns,
      activeConflict,
    ],
  );

  const conflictFormatContext = useMemo<PoolConflictFormatContext>(
    () => ({
      profiles: routingProfiles ?? [],
      nameOfAccount,
      nameOfSignIn,
    }),
    [routingProfiles, nameOfAccount, nameOfSignIn],
  );

  const handleSaveAdvancedPatch = useCallback(
    (patch: PoolAdvancedPatch) => {
      if (!activeSavedPool) return;
      const effectivePool = getEffectivePool(activeSavedPool.id) ?? activeSavedPool;
      const toggledKind = patch.disabledKinds
        ? detectSingleKindToggle(effectivePool.disabledKinds, patch.disabledKinds)
        : undefined;
      const attempt: PoolAttemptedEdit = {
        kind: "advanced",
        patch,
        ...(toggledKind ? { toggledKind } : {}),
      };
      enqueueEdit(activeSavedPool, attempt);
    },
    [activeSavedPool, getEffectivePool, enqueueEdit],
  );

  const handleAddSignInToPool = useCallback(
    (profileId: string) => {
      if (!activeSavedPool) return;
      const effectivePool = getEffectivePool(activeSavedPool.id) ?? activeSavedPool;
      const existing = (effectivePool.harnessSignIns ?? []).map((entry) => entry.profileId);
      if (existing.includes(profileId)) return;
      const attempt: PoolAttemptedEdit = {
        kind: "add-sign-in",
        profileId,
        label: nameOfSignIn(profileId) ?? profileId,
      };
      enqueueEdit(activeSavedPool, attempt);
    },
    [activeSavedPool, getEffectivePool, nameOfSignIn, enqueueEdit],
  );

  const handleRemoveSignInFromPool = useCallback(
    (profileId: string) => {
      if (!activeSavedPool) return;
      const attempt: PoolAttemptedEdit = {
        kind: "remove-sign-in",
        profileId,
        label: nameOfSignIn(profileId) ?? profileId,
      };
      enqueueEdit(activeSavedPool, attempt);
    },
    [activeSavedPool, nameOfSignIn, enqueueEdit],
  );

  const handleChangeAllowedHarnesses = useCallback(
    (next: string[] | null) => {
      if (!activeSavedPool) return;
      enqueueAllowedHarnesses(activeSavedPool, next);
    },
    [activeSavedPool, enqueueAllowedHarnesses],
  );

  const handleRedoConflict = useCallback(() => {
    if (!activeConflict) return;
    redoConflict(activeConflict, activeSavedPool ?? activeConflict.freshPool);
  }, [activeConflict, activeSavedPool, redoConflict]);

  const clearPoolRepairError = useCallback((poolId: string) => {
    setRepairErrorsByPool((prev) => {
      if (!(poolId in prev)) return prev;
      const next = { ...prev };
      delete next[poolId];
      return next;
    });
  }, []);

  const handleReloadPool = useCallback(async () => {
    if (activePool) {
      await waitForPoolQueue(activePool.id);
      clearPoolConflict(activePool.id);
      clearPoolRepairError(activePool.id);
    }
    await reloadPools();
  }, [activePool, waitForPoolQueue, clearPoolConflict, clearPoolRepairError, reloadPools]);

  const handleRepairPool = useCallback(async () => {
    if (!activeSavedPool || activeSavedPool.revision !== null) return;
    await waitForPoolQueue(activeSavedPool.id);
    const plan = planNullRevisionRepair(activeSavedPool, conflictFormatContext);
    clearPoolRepairError(activeSavedPool.id);
    setSavingPool(true);
    try {
      // Repair writes omit `expectedRevision` and never combine with other edits.
      const repaired = await updateAccountPool(gw, plan.input);
      adoptPoolRow(repaired);
      clearPoolConflict(repaired.id);
      clearPoolRepairError(repaired.id);
      if (typeof repaired.revision === "string") {
        toast.success(`Repaired ${repaired.name}.`);
      } else {
        toast.info(`${repaired.name} still needs another repair step.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not repair pool.";
      setRepairErrorsByPool((prev) => ({ ...prev, [activeSavedPool.id]: message }));
      toast.error(message);
    } finally {
      setSavingPool(false);
    }
  }, [
    activeSavedPool,
    waitForPoolQueue,
    conflictFormatContext,
    gw,
    adoptPoolRow,
    clearPoolConflict,
    clearPoolRepairError,
  ]);

  const handleReauthSignIn = useCallback(
    async (signIn: MachineSignInRecord) => {
      setReauthingSignInId(signIn.id);
      try {
        const res = await harnessManagerSource.reauthSignIn({
          harness: signIn.harness,
          machine: signIn.machine,
          storeId: signIn.storeId,
        });
        const place = signInPlaceLabel(signIn);
        const own =
          res.status === "already_running"
            ? `Sign-in is already open on ${place}.`
            : `Sign-in started on ${place}. Complete it in the browser there.`;
        toast.success(place === signIn.machine ? (res.message ?? own) : own);
        void loadProviders();
      } catch (err) {
        toast.error(
          err instanceof Error
            ? err.message
            : `Could not start sign-in on ${signInPlaceLabel(signIn)}.`,
        );
      } finally {
        setReauthingSignInId(null);
      }
    },
    [harnessManagerSource, loadProviders],
  );

  const handleConfirmSignInIdentity = useCallback(
    async (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => {
      if (!harnessManagerSource.confirmIdentity) return;
      setConfirmingSignInId(signIn.id);
      setConfirmSignInErrors((prev) => {
        if (!(signIn.id in prev)) return prev;
        const next = { ...prev };
        delete next[signIn.id];
        return next;
      });
      try {
        const res = await harnessManagerSource.confirmIdentity(confirmIdentityParamsOf(usageSignIn, signIn));
        if (isConfirmSignInIdentityRefused(res)) {
          setConfirmSignInErrors((prev) => ({
            ...prev,
            [signIn.id]: { ...(res.code ? { code: res.code } : {}), message: res.message },
          }));
          return;
        }
        invalidateProviderUsage();
        void loadProviders();
      } catch (err) {
        const message = err instanceof Error ? err.message : "Could not confirm this account.";
        setConfirmSignInErrors((prev) => ({ ...prev, [signIn.id]: { message } }));
      } finally {
        setConfirmingSignInId(null);
      }
    },
    [harnessManagerSource, loadProviders],
  );

  const handleRefreshSignIn = useCallback(
    async (signIn: SignInIdentityActionTarget, usageSignIn?: SignInUsageInfo) => {
      setRefreshingSignInId(signIn.id);
      try {
        const params = confirmIdentityParamsOf(usageSignIn, signIn);
        await harnessManagerSource.refreshSignIns({
          harness: params.harness,
          machine: params.machine,
          storeId: params.storeId,
        });
        setConfirmSignInErrors((prev) => {
          if (!(signIn.id in prev)) return prev;
          const next = { ...prev };
          delete next[signIn.id];
          return next;
        });
        invalidateProviderUsage();
        void loadProviders();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not refresh sign-in status.");
      } finally {
        setRefreshingSignInId(null);
      }
    },
    [harnessManagerSource, loadProviders],
  );

  const handlePrepareDeletePool = useCallback(
    async (poolId: string): Promise<boolean> => {
      const settled = await waitForPoolQueue(poolId);
      if (!settled.ok) return false;
      const [listed] = await Promise.all([reloadPools(), loadBoundKeys()]);
      if (!listed || !listed.supported) {
        toast.error("Could not refresh this pool before deleting. Try again.");
        return false;
      }
      if (!listed.pools.some((pool) => pool.id === poolId)) {
        toast.info("This pool was already deleted.");
        return false;
      }
      return true;
    },
    [waitForPoolQueue, reloadPools, loadBoundKeys],
  );

  const handleDeletePool = useCallback(
    async (poolId: string): Promise<PoolDeleteRefusal | void> => {
      const target = pools.find((p) => p.id === poolId);
      setSavingPool(true);
      try {
        const refusal = await deleteAccountPool(gw, poolId, target?.name);
        if (isPoolDeleteRefusal(refusal)) {
          return refusal;
        }
        clearPoolConflict(poolId);
        setPools((prev) => prev.filter((p) => p.id !== poolId));
        if (activePoolId === poolId) {
          setActivePoolId(defaultPoolId);
          setAccountFilter("all");
        }
        toast.success(`Deleted ${target?.name ?? "pool"}.`);
        // `pools.delete` is not covered by `expectedRevision`; reload pools before clearing busy so the next edit sees fresh revisions.
        await reloadPools();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not delete pool.");
      } finally {
        setSavingPool(false);
      }
    },
    [pools, gw, clearPoolConflict, setPools, activePoolId, defaultPoolId, reloadPools],
  );

  const handleDeletePoolAfterQueue = useCallback(
    async (poolId: string) => {
      const settled = await waitForPoolQueue(poolId);
      if (!settled.ok) return;
      return handleDeletePool(poolId);
    },
    [waitForPoolQueue, handleDeletePool],
  );

  // One switch of an account's Used for panel. The panel shows the switch where
  // it was moved while this writes; the runtime's answer, read back after the
  // write whether it took or not, is what the page draws next.
  const switchUse = useCallback(
    async (
      p: ProviderInfo,
      kind: RoutingKind,
      place: AccountPlace,
      shown?: UsedForShownBilling,
      accountLabel?: string,
    ): Promise<void> => {
      let billingRefusal: UsedForBillingChangedError | null = null;
      try {
        const { clearedAllowed } = await setUsedForPlace(gw, {
          profileId: p.id,
          kind,
          place,
          ...(shown ? { shown } : {}),
        });
        if (clearedAllowed.length > 0) {
          const count = clearedAllowed.length === 1 ? "1 model" : `${clearedAllowed.length} models`;
          toast.success(
            `${count} allowed one by one for ${ROUTING_KIND_LABELS[kind]} on ${providerDisplayName(p.provider)} switched off with it.`,
          );
        }
      } catch (err) {
        if (err instanceof UsedForBillingChangedError) {
          billingRefusal = err;
        } else {
          toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const fresh = await readUsedFor(gw, p.id).catch(() => undefined);
      setUsedFor((prev) => {
        if (fresh) return { ...prev, [p.id]: fresh };
        // No answer: the account's panel goes rather than show a switch the runtime did not confirm.
        const { [p.id]: _gone, ...rest } = prev;
        return rest;
      });
      if (billingRefusal) {
        toast.error(
          usedForBillingRefusedMessage(ROUTING_KIND_LABELS[kind], accountLabel ?? accountName(p), shown),
        );
      }
    },
    [gw],
  );

  // The answer to an account's plan question, or its correction, with every use's place. A refusal is the window's to
  // show; once saved, the accounts are read again, since the account's kind follows from the answer too.
  const confirmPlan = useCallback(
    async (p: ProviderInfo, places: UsedForPlaces, plan: PlanAnswerGiven): Promise<void> => {
      const { clearedAllowed } = await confirmUsedFor(gw, p.id, places, plan);
      const cleared = clearedWithPlanAnswer(clearedAllowed, providerDisplayName(p.provider));
      if (cleared) toast.success(cleared);
      const fresh = await readUsedFor(gw, p.id).catch(() => undefined);
      setUsedFor((prev) => {
        if (fresh) return { ...prev, [p.id]: fresh };
        const { [p.id]: _gone, ...rest } = prev;
        return rest;
      });
      void loadProviders();
    },
    [gw, loadProviders],
  );

  const activeAccountCount = useMemo(
    () => accountEntries.filter((row) => row.extensionRetired !== true).length,
    [accountEntries],
  );

  // The top line reads every active account's rows (never retired or absent-extension
  // accounts, which cannot route or bill); the kinds nothing is used for automatically
  // are the runtime's lists (models.purposes), and chat's is the accounts' own answer for chat.
  const isAccountOff = (row: ProviderInfo): boolean =>
    row.extensionRetired === true ||
    row.extensionStatus === "extension_not_installed" ||
    row.providerSwitchedOff === true ||
    standingOperatorDisable(row) !== null ||
    isAccountNotUsedInArc(row.uses);
  const isRowOffForBillLine = (row: ProviderInfo): boolean => {
    if (isAccountOff(row) || row.routerPaused === true || row.disabledInRouter === true) return true;
    const routerOwner = row.via?.connectionProfileId ? providerById.get(row.via.connectionProfileId) : undefined;
    return Boolean(routerOwner && isAccountOff(routerOwner));
  };
  const toBillLineAccounts = (rows: readonly ProviderInfo[]): BillLineAccount[] =>
    rows.flatMap((row) => {
      if (isRowOffForBillLine(row)) return [];
      const answer = usedFor[row.id];
      return answer ? [{ profileId: row.id, name: disambiguatedAccountNames[row.id] ?? accountName(row), rows: answer.rows }] : [];
    });
  const listedAccounts = toBillLineAccounts(orderedProviders);
  // What can add to a bill is the whole install's, not the open pool's list: a router's own connection is drawn in
  // the Routers block, and another pool's accounts under its own tab. An account the page says is in no pool counts
  // only for a coding harness that has it in its own list, since nothing else uses it by itself until it is placed.
  const listedIds = new Set(orderedProviders.map((row) => row.id));
  const inNoPool = new Set(poolsSupported && pools.length > 1 ? unpooledProfileIds : []);
  // With pools, a router with accounts synced behind it is used by itself through those accounts, each a row of its
  // own; its own connection counts only for a coding harness that has it in its own list.
  const routersWithAccounts = new Set(
    poolsSupported ? accountEntries.flatMap((row) => (row.via ? [row.via.connectionProfileId] : [])) : [],
  );
  const defaultPool = poolsSupported ? pools.find((pool) => pool.id === defaultPoolId) : undefined;
  const onlyByHarness = (id: string) => routersWithAccounts.has(id) || (inNoPool.has(id) && !listedIds.has(id));
  const billLineAccounts = [
    ...toBillLineAccounts(routerConnections),
    ...listedAccounts,
    ...toBillLineAccounts(accountEntries.filter((row) => !listedIds.has(row.id))),
  ].map((account) => {
    if (onlyByHarness(account.profileId)) return { ...account, rows: account.rows.filter((row) => row.harnessBills) };
    // `modelsOff` is Default Pool's view of a kind's list: it says nothing of an account only another pool has.
    if (!defaultPool || defaultPool.accountOrder.includes(account.profileId)) {
      if (!meaningIndexUsesProvider(purposes.purposes?.purposes?.embedding?.lists, providerById.get(account.profileId)?.provider)) {
        return account;
      }
      return {
        ...account,
        rows: account.rows.map((row) => (row.kind === "embedding" ? { ...row, modelsOff: undefined } : row)),
      };
    }
    return { ...account, rows: account.rows.map((row) => ({ ...row, modelsOff: undefined })) };
  });
  // Every active account on the page has the runtime's answer: a legacy key or a
  // failed read is no evidence that nothing bills, nor that chat has nothing.
  const usedForComplete = providers.every(
    (row) => row.keyless === true || isMachineSignIn(row) || row.extensionRetired === true || usedFor[row.id] !== undefined,
  );
  const activeUsedForAnswers = providers
    .filter((row) => !isMachineSignIn(row) && row.extensionRetired !== true && row.extensionStatus !== "extension_not_installed")
    .map((row) => usedFor[row.id])
    .filter((answer): answer is UsedForAnswer => answer !== undefined);
  const quietKinds = kindsWithNothingAutomatic({
    purposes: purposes.purposes,
    served: listedAccounts.flatMap((account) => account.rows.map((row) => row.kind)),
    // Chat's answer is the accounts' own; a keyless endpoint has no account and serves chat by itself.
    chatHasAutomaticAccount:
      !usedForComplete ||
      providers.some(
        (row) => row.keyless === true && row.extensionRetired !== true && row.providerSwitchedOff !== true,
      ) ||
      activeUsedForAnswers.some((answer) => answer.rows.some((row) => row.kind === "chat" && usedByItself(row))),
  });

  const openDetail = useCallback((profileId: string, focus?: "used-for") => {
    setDetailFocusSection(focus);
    setDetailProviderId(profileId);
  }, []);

  /** A press on an account's row: at the uses when its plan question waits there. */
  const openAccountWindow = (profileId: string) =>
    openDetail(profileId, usedFor[profileId]?.planQuestion !== undefined ? "used-for" : undefined);

  const showAccount = useCallback((profileId: string) => {
    setFocusAccount(profileId);
  }, []);
  // Bring the named account into view and open its unified window focused on Used for.
  useEffect(() => {
    if (!focusAccount || !providerById.has(focusAccount)) return;
    const row = document.querySelector(`[data-routing-row="${focusAccount.replace(/["\\]/g, "\\$&")}"]`);
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    setDetailFocusSection("used-for");
    setDetailProviderId(focusAccount);
    setFocusAccount(null);
  }, [focusAccount, providerById]);

  useEffect(() => {
    if (status !== "connected") return;
    void loadProviders();
    // A provider can be connected / removed from OTHER surfaces too: the
    // add-provider modal, the agent `providers` tool, an auth flush, or a second
    // browser tab. Those emit `config.changed` (the runtime's catalogue-changed
    // broadcast). The model picker already listens for it; this list must too,
    // or it goes stale until a manual reload even though the picker updated.
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const unsub = gw.on("config.changed", () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void loadProviders();
      }, PROVIDER_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsub();
    };
  }, [status, gw, loadProviders]);

  // MIGRATE a legacy env-var credential onto the secure store (auth-profiles +
  // providers.db) via the plugin's providers.migrateFromEnv RPC. Hot, no restart:
  // the runtime stores the key (reused providers.connect path) and clears the
  // 1p.json env.vars entry under the config lock.
  const handleMigrate = useCallback(
    (p: ProviderInfo) => {
      const target = p.canonicalProvider ?? p.provider;
      void (async () => {
        setMigrating(p.id);
        try {
          const res = await gw.request("providers.migrateFromEnv", { provider: target });
          if (!res.ok) throw new Error(res.error?.message ?? "request failed");
          const payload = res.payload as { bakedEnvRemains?: boolean };
          if (payload?.bakedEnvRemains) {
            toast.success(
              "Migrated to the secure store. A container/system env var remains and can't be removed here; the stored credential now takes precedence.",
            );
          } else {
            toast.success(`Migrated ${providerDisplayName(target)} to the secure store.`);
          }
          // providers.connect broadcasts config.changed (the listener reloads);
          // force a reload too so the card updates immediately.
          void loadProviders();
        } catch (err) {
          toast.error(`Couldn't migrate: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setMigrating(null);
        }
      })();
    },
    [gw, loadProviders],
  );

  // A removal that would disconnect a provider while things still name it answers with the list and removes
  // nothing; it is asked about here, and "Disconnect anyway" sends the same removal with the list's fingerprint.
  const [referencesAsk, setReferencesAsk] = useState<{
    profileId: string;
    name: string;
    left: ReferencesLeft;
    acknowledgeDependents?: string;
    removeDerivedCount?: number;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);
  // Removing any account while things depend on it answers first with the list: only chats pinned to it ask
  // once, and "Remove" sends the same removal with its fingerprint, carried through every later ask; anything else
  // refuses, and the window only closes.
  const [dependentsAsk, setDependentsAsk] = useState<{
    profileId: string;
    name: string;
    left: AccountDependentsLeft;
    removeDerivedCount?: number;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);
  // Disconnecting a router connection asks once with its synced account count.
  const [disconnectAsk, setDisconnectAsk] = useState<{
    profileId: string;
    name: string;
    syncedCount: number;
    acknowledgeDependents?: string;
    acknowledgeReferences?: string;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);

  // Removing a Player One AI plan account asks once, in the runtime's words (it may be the only AI); "Remove" sends the
  // same removal confirmed, with any references answer already given carried on.
  const [planAsk, setPlanAsk] = useState<{
    profileId: string;
    name: string;
    ask: PlayerOnePlanRemoveAsk;
    acknowledgeDependents?: string;
    acknowledgeReferences?: string;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);

  // Disconnecting a provider that has 1p.json entries asks once naming each entry before removing them (T-1209).
  const [configEntriesAsk, setConfigEntriesAsk] = useState<{
    profileId: string;
    name: string;
    ask: DisconnectConfigEntriesAsk;
    acknowledgeDependents?: string;
    acknowledgeReferences?: string;
    confirmPlayerOnePlanRemove?: boolean;
    confirmPoolIds?: string[];
    removeDerivedCount?: number;
  } | null>(null);

  const removeAccount = useCallback((
    profileId: string,
    opts: {
      acknowledgeDependents?: string;
      acknowledgeReferences?: string;
      removeDerivedCount?: number;
      confirmPlayerOnePlanRemove?: boolean;
      confirmPoolIds?: string[];
      confirmConfigEntries?: string[];
    } = {},
  ) => {
    void (async () => {
      setRemoving(profileId);
      try {
        const provider = providers.find(p => p.id === profileId);
        const isConfigProvider = profileId.endsWith(":config");
        // The dependents answer, once given, rides along with every later ask of the same removal.
        const carried = opts.acknowledgeDependents ? { acknowledgeDependents: opts.acknowledgeDependents } : {};
        const ack = {
          ...carried,
          ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
          ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          ...(opts.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
          ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
          ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
            ? { confirmConfigEntries: opts.confirmConfigEntries }
            : {}),
        };
        const askAboutDependents = (res: { ok: boolean; payload?: unknown }): boolean => {
          const left = accountDependentsLeftOf(res);
          if (!left) return false;
          setDependentsAsk({
            profileId,
            name: provider ? accountName(provider) : profileId,
            left,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
              ? { confirmConfigEntries: opts.confirmConfigEntries }
              : {}),
          });
          return true;
        };
        const askAbout = (res: { ok: boolean; payload?: unknown }): boolean => {
          const left = referencesLeftOf(res);
          if (!left) return false;
          setReferencesAsk({
            profileId,
            name: provider ? accountName(provider) : providerDisplayName(left.from),
            left,
            ...carried,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
              ? { confirmConfigEntries: opts.confirmConfigEntries }
              : {}),
          });
          return true;
        };
        const askAboutPools = (res: { ok?: boolean; error?: unknown }): boolean => {
          const poolConfirm = poolDisconnectConfirmOf(res);
          if (!poolConfirm) return false;
          setMembershipNote(
            opts.confirmPoolIds && opts.confirmPoolIds.length > 0
              ? "Its pools changed; confirm disconnecting it from these."
              : null,
          );
          setMembershipAsk({
            kind: "disconnect",
            account: membershipAccount(profileId),
            pools: poolConfirm.pools,
          });
          void reloadPools();
          return true;
        };
        const askAboutConfigEntries = (res: { ok?: boolean; error?: unknown }): boolean => {
          const cfgAsk = configEntriesConfirmOf(res);
          if (!cfgAsk) return false;
          setConfigEntriesAsk({
            profileId,
            name: provider ? accountName(provider) : providerDisplayName(cfgAsk.provider || profileId),
            ask: cfgAsk,
            ...carried,
            ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
            ...(opts.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          });
          return true;
        };

        if (isConfigProvider && provider) {
          // Provider CONNECTION lives in the runtime providers store now; the
          // config-resolution overlay re-injects any store provider the config
          // lacks. `providers.delete` removes the store row AND any 1p.json
          // entries (after confirm); keep the fallback config.patch only if a
          // config copy somehow remains.
          const deleted = await gw.request("providers.delete", { id: provider.provider, ...ack }).catch(() => undefined);
          if (deleted && askAboutDependents(deleted)) return;
          if (deleted && askAbout(deleted)) return;
          if (deleted && askAboutPools(deleted)) return;
          if (deleted && askAboutConfigEntries(deleted)) return;
          // The connection holds Player One AI's plan accounts: removing it asks first, as the account's removal does.
          const plan = deleted ? playerOnePlanRemoveAskOf(deleted) : undefined;
          if (plan) {
            setPlanAsk({
              profileId,
              name: accountName(provider),
              ask: plan,
              ...carried,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
              ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
              ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: opts.confirmConfigEntries }
                : {}),
            });
            return;
          }
          // Config-based provider: providers.delete already removes models.providers.<id> from 1p.json (T-1209).
          // Keep the fallback config.patch only when providers.delete did not already remove that config entry.
          const removedCfg = (deleted?.payload as { removedConfigEntries?: unknown } | undefined)?.removedConfigEntries;
          const removedProviderEntry =
            deleted?.ok === true &&
            Array.isArray(removedCfg) &&
            removedCfg.some((entry) => entry === `models.providers.${provider.provider}`);
          if (removedProviderEntry) {
            setProviders(prev => prev.filter(p => p.id !== profileId));
            setDetailProviderId(current => (current === profileId ? null : current));
            setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
            markModelCatalogChanged();
            await reloadPools();
          } else {
            const configRes = await gw.request("config.get", {});
            if (configRes.ok) {
              const configPayload = configRes.payload as { config?: Record<string, unknown>; hash?: string };
              const baseHash = configPayload.hash;
              const raw = JSON.stringify({ models: { providers: { [provider.provider]: null } } });
              // [g1-patch] config.patch requires acknowledged_skills_loaded:true;
              // the UI acknowledges on the operator's behalf (human-supervised).
              const patchParams: Record<string, unknown> = {
                raw,
                acknowledged_skills_loaded: true,
              };
              if (baseHash) patchParams.baseHash = baseHash;
              const patchRes = await gw.request("config.patch", patchParams);
              if (patchRes.ok) {
                setProviders(prev => prev.filter(p => p.id !== profileId));
                setDetailProviderId(current => (current === profileId ? null : current));
                setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
                markModelCatalogChanged();
                await reloadPools();
              } else {
                showRemoveError(provider.provider, patchRes.error?.message);
              }
            }
          }
        } else {
          const res = await gw.request("onboard.auth.remove", { profileId, ...ack });
          if (askAboutDependents(res)) return;
          if (askAbout(res)) return;
          if (askAboutPools(res)) return;
          if (askAboutConfigEntries(res)) return;
          const plan = playerOnePlanRemoveAskOf(res);
          if (plan) {
            setPlanAsk({
              profileId,
              name: provider ? accountName(provider) : profileId,
              ask: plan,
              ...carried,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
              ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
              ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: opts.confirmConfigEntries }
                : {}),
            });
            return;
          }
          const syncedCount = connectionDisconnectCountOf(res);
          if (syncedCount !== undefined) {
            setDisconnectAsk({
              profileId,
              name: provider ? accountName(provider) : profileId,
              syncedCount,
              ...carried,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
              ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
              ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: opts.confirmConfigEntries }
                : {}),
            });
            return;
          }
          if (res.ok) {
            const cleanupNotice = configCleanupNoticeOf(res, provider ? accountName(provider) : profileId);
            if (cleanupNotice) {
              if (cleanupNotice.kind === "error") toast.error(cleanupNotice.message);
              else toast.info(cleanupNotice.message);
            }
            // The router's own account takes the accounts derived from it; the next read confirms.
            if (opts.removeDerivedCount !== undefined) void loadProviders();
            setProviders(prev => prev.filter(p => p.id !== profileId));
            setDetailProviderId(current => (current === profileId ? null : current));
            setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
            markModelCatalogChanged();
            await reloadPools();
          } else {
            showRemoveError(provider?.provider ?? profileId, res.error?.message);
          }
        }
      } catch (err) {
        showRemoveError(profileId, err instanceof Error ? err.message : String(err));
      } finally {
        setRemoving(null);
      }
    })();
  }, [gw, providers, loadProviders, membershipAccount, reloadPools]);

  const closeMembership = useCallback(() => {
    setMembershipAsk(null);
    setMembershipNote(null);
  }, []);

  const handleMembershipRemove = useCallback(
    async (alsoFromPoolIds: string[]) => {
      if (membershipAsk?.kind !== "remove") return;
      const ask = membershipAsk;
      setMembershipBusy(true);
      const affectedPoolIds = [...new Set([ask.pool.id, ...alsoFromPoolIds])];
      const settled = await Promise.all(affectedPoolIds.map((id) => waitForPoolQueue(id)));
      if (settled.some((result) => !result.ok)) {
        setMembershipBusy(false);
        closeMembership();
        return;
      }
      try {
        await removeAccountFromPool(gw, { profileId: ask.account.id, poolId: ask.pool.id, alsoFromPoolIds });
        closeMembership();
        setDetailProviderId((current) => (current === ask.account.id ? null : current));
        toast.success(`Removed ${ask.account.name} from ${ask.pool.name}.`);
      } catch (err) {
        setMembershipNote(err instanceof Error ? err.message : "Could not remove it from the pool.");
      } finally {
        await reloadPools();
        setMembershipBusy(false);
      }
    },
    [membershipAsk, waitForPoolQueue, gw, closeMembership, reloadPools],
  );

  const handleMembershipDisconnect = useCallback(async (alsoFromPoolIds: string[] = []) => {
    const ask = membershipAsk;
    if (!ask) return;
    const affectedPoolIds = new Set<string>(alsoFromPoolIds);
    if (ask.kind !== "disconnect" && ask.kind !== "edit") {
      affectedPoolIds.add(ask.pool.id);
    }
    const affectedAccountIds =
      ask.kind === "remove" || ask.kind === "disconnect" ? [ask.account.id] : ask.accounts.map((a) => a.id);
    for (const pool of effectivePools) {
      if (affectedAccountIds.some((id) => pool.accountOrder.includes(id))) {
        affectedPoolIds.add(pool.id);
      }
    }
    if (affectedPoolIds.size > 0) {
      setMembershipBusy(true);
      const settled = await Promise.all([...affectedPoolIds].map((id) => waitForPoolQueue(id)));
      if (settled.some((result) => !result.ok)) {
        setMembershipBusy(false);
        closeMembership();
        return;
      }
      if (ask.kind === "disconnect") {
        setMembershipBusy(false);
      }
    }
    if (ask.kind === "disconnect") {
      // Explicit full disconnect from the details window: one confirm naming the live pools, then removeAccount
      // sends `confirmPoolIds` and handles any follow-up asks (references, plan, router copies, or stale pools).
      closeMembership();
      removeAccount(ask.account.id, {
        ...(alsoFromPoolIds.length > 0 ? { confirmPoolIds: alsoFromPoolIds } : {}),
      });
      return;
    }
    const ids = ask.kind === "remove" ? [ask.account.id] : ask.accounts.map((a) => a.id);
    setMembershipBusy(true);
    let confirmedPoolsByAccount: Readonly<Record<string, AccountPoolRef[]>> | undefined =
      ask.kind === "remove" ? undefined : ask.poolsByAccount;
    if (ask.kind === "remove") {
      // The server decides whether this is the last pool (review P3-8): another tab may have added the account to a
      // pool this page doesn't show yet. Only its refusal naming this account leads on to the disconnect.
      try {
        await removeAccountFromPool(gw, { profileId: ask.account.id, poolId: ask.pool.id, alsoFromPoolIds });
        closeMembership();
        setDetailProviderId((current) => (current === ask.account.id ? null : current));
        toast.success(`Removed ${ask.account.name} from ${ask.pool.name}; it stays in another pool.`);
        await reloadPools();
        setMembershipBusy(false);
        return;
      } catch (err) {
        if (!(err instanceof PoolOrphansError && err.accounts.some((a) => a.id === ask.account.id))) {
          setMembershipNote(err instanceof Error ? err.message : "Could not remove it from the pool.");
          await reloadPools();
          setMembershipBusy(false);
          return;
        }
        confirmedPoolsByAccount = err.poolsByAccount;
      }
    }
    const confirmPoolIdsFor = (id: string): string[] => {
      const fromRefusal = confirmedPoolsByAccount?.[id]?.map((p) => p.id);
      if (fromRefusal && fromRefusal.length > 0) return fromRefusal;
      if (ask.kind === "remove") return [ask.pool.id, ...alsoFromPoolIds];
      return [ask.pool.id];
    };
    // The change that waits on the disconnects.
    const apply = async () => {
      if (ask.kind === "remove") {
        setDetailProviderId((current) => (current === ask.account.id ? null : current));
        toast.success(`Disconnected ${ask.account.name}.`);
      }
    };
    try {
      const result = await disconnectThenApply({
        ids,
        nameOf: (id) => membershipAccount(id).name,
        remove: (id) => {
          const confirmPoolIds = confirmPoolIdsFor(id);
          return gw.request("onboard.auth.remove", {
            profileId: id,
            ...(confirmPoolIds.length > 0 ? { confirmPoolIds } : {}),
          });
        },
        asksOwnQuestion: (res) =>
          Boolean(
            accountDependentsLeftOf(res) ||
              referencesLeftOf(res) ||
              playerOnePlanRemoveAskOf(res) ||
              configEntriesConfirmOf(res) ||
              connectionDisconnectCountOf(res) !== undefined,
          ),
        handledElsewhere: (id) => id.endsWith(":config"),
        handOver: (id) => {
          const confirmPoolIds = confirmPoolIdsFor(id);
          removeAccount(id, confirmPoolIds.length > 0 ? { confirmPoolIds } : {});
        },
        apply,
      });
      if (!result.applied) {
        await reloadPools();
        const note = disconnectStopNote(result, ask.kind === "remove" ? undefined : ask.pool.name);
        if (result.stopped?.asks) {
          // Its own ask is on screen now: this dialog steps aside and the page says what happened.
          closeMembership();
          toast.info(note);
        } else {
          setMembershipNote(note);
        }
        return;
      }
      closeMembership();
    } catch (err) {
      setMembershipNote(err instanceof Error ? err.message : "Could not finish that.");
    } finally {
      await reloadPools();
      setMembershipBusy(false);
      void loadProviders();
    }
  }, [
    membershipAsk,
    effectivePools,
    waitForPoolQueue,
    gw,
    membershipAccount,
    removeAccount,
    reloadPools,
    closeMembership,
    loadProviders,
  ]);

  const handleClearCooldown = useCallback(async (p: ProviderInfo, confirm = false) => {
    setClearingCooldown(p.id);
    try {
      // Clear ONLY this account (by profileId == p.id). Never pass it as
      // `provider` -- that branch wipes every account of the provider.
      const result = confirm
        ? await clearAccountCooldown(gw, p.id, { confirm: true })
        : await clearAccountCooldown(gw, p.id);
      const activeHold = result?.routerHolds?.find((hold) => hold.routerStillHolding) ?? null;
      setRouterHolds((prev) => {
        const next = { ...prev };
        if (activeHold) next[p.id] = activeHold;
        else delete next[p.id];
        return next;
      });
      invalidateProviderUsage(); // nudge the cooldown poll + usage chips to refetch now
      if (activeHold) {
        toast.info(activeHold.note ?? `${providerDisplayName(p.provider)}: still held by ${p.via?.label ?? "the router"}`);
      } else {
        toast.success(`${providerDisplayName(p.provider)} cooldown cleared`);
      }
    } catch (e) {
      toast.error(`Couldn't clear cooldown: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setClearingCooldown(null);
    }
  }, [gw]);

  const handleTest = useCallback(async (p: ProviderInfo) => {
    setTestResults(prev => ({ ...prev, [p.id]: { status: "testing" } }));
    try {
      // The provider decides how its account is tested; a row with no stored
      // account (a legacy environment key, a keyless endpoint) names none.
      const result = await testAccount(gw, {
        provider: p.provider,
        ...(p.source === "profile" ? { account: p.id } : {}),
      });
      setTestResults(prev => ({
        ...prev,
        [p.id]: result.ok
          ? { status: "ok", method: result.method, line: accountTestPassLine(result) }
          : {
              status: "fail",
              method: result.method,
              title: accountTestFailureTitle(result),
              error: result.message,
              issue: result.issue,
            },
      }));
      invalidateProviderUsage();
    } catch (err) {
      setTestResults(prev => ({
        ...prev,
        [p.id]: {
          status: "fail",
          title: "The test could not run",
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  }, [gw]);

  // `providerId` opens that card's connect step; a reconnect names the account and, when a refresh fell back to
  // a sign-in, why.
  const openModal = useCallback((providerId?: string, profileId?: string, notice?: string) => {
    setAddOpening(providerId ? { step: "connect", providerId, profileId, notice } : { step: "choose" });
    setAddOpen(true);
  }, []);

  // A router's address, set or changed: its own connect card on the same account, so the account keeps its id and
  // no second one is made. The card asks for this account's key again, and the address is the router's: every other
  // account on it moves with it, and any linked management key is unlinked (G29) so the old key is never sent to the
  // new address. The card states both in plain words and asks once before it saves.
  const openAddress = useCallback(
    (p: ProviderInfo) => {
      const others = providers
        .filter((other) => other.provider === p.provider && other.id !== p.id && other.source === "profile")
        .map((other) => accountName(other));
      setDetailProviderId(null);
      setAddOpening({
        step: "connect",
        providerId: p.provider,
        profileId: p.id,
        address: {
          ...(p.baseUrl ? { current: p.baseUrl } : {}),
          ...(others.length > 0 || p.routerKeyLinked ? { alsoMoves: { accounts: others, managementKey: p.routerKeyLinked === true } } : {}),
        },
      });
      setAddOpen(true);
    },
    [providers],
  );

  const openRotateKey = useCallback((p: ProviderInfo) => {
    setDetailProviderId(null);
    setAddOpening({
      step: "connect",
      providerId: p.provider,
      profileId: p.id,
      ...(p.baseUrl ? { address: { current: p.baseUrl } } : {}),
      rotateKey: true,
    });
    setAddOpen(true);
  }, []);

  // The page title's own actions (Settings.tsx's PageHeader actions):
  // - Default Pool only: plain "Add account" button, zero pool words (no "New pool").
  // - Several pools: the pool tab strip owns "+ New pool" and the open pool tab owns
  //   "Add account", so the page header stays quiet without duplicating either button.
  // Memoized so function identity stays stable across renders.
  const providersPresent = hasManagedProviders;
  const multiPool = !embedded && poolsSupported && displayPools.length > 1;
  const addProviderTrigger = useMemo(
    () => (providersPresent && !multiPool ? () => openModal() : null),
    [providersPresent, multiPool, openModal],
  );
  const openCreatePoolModal = useCallback(() => {
    setCreatePoolOpen(true);
  }, []);
  useRegisterProviderAddTrigger(addProviderTrigger);
  useRegisterNewPoolTrigger(null);
  useRegisterAccountCount(embedded || loading || activeAccountCount === 0 ? null : activeAccountCount);

  // The row of an account whose last step was closed early offers it again, in the same dialog.
  const openStep = useCallback((p: ProviderInfo) => {
    const baseName = accountName(p);
    const stepName =
      !isViaAccount(p) && p.baseUrl && isRouterConnectionRow(p)
        ? routerConnectedAccountName(baseName, p.baseUrl)
        : baseName;
    setAddOpening({ step: "used-for", profileId: p.id, accountName: stepName });
    setAddOpen(true);
  }, []);

  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [syncingRouter, setSyncingRouter] = useState<string | null>(null);
  const [refreshMsg, setRefreshMsg] = useState<Record<string, { text: string; ok: boolean }>>({});
  // Last-sign-in notes the operator dismissed, by profile id -> the attempt's
  // time, so a dismissed note stays dismissed and a newer failure shows again.
  const [dismissedSignIns, setDismissedSignIns] = useState<Record<string, string>>(readDismissedSignIns);
  const dismissLastSignIn = useCallback((profileId: string, at: string) => {
    setDismissedSignIns((prev) => {
      const next = { ...prev, [profileId]: at };
      writeDismissedSignIns(next);
      return next;
    });
  }, []);

  const handleRefresh = useCallback(async (p: ProviderInfo) => {
    // Only OAuth credentials can be refreshed; others go straight to re-auth.
    if (p.type !== "oauth") {
      if (isViaAccount(p)) return;
      openModal(setupIdForProvider(p, activeProviderDefs), p.id);
      return;
    }

    setRefreshing(p.id);
    setRefreshMsg((prev) => { const next = { ...prev }; delete next[p.id]; return next; });
    let res: Awaited<ReturnType<typeof gw.request>>;
    try {
      res = await gw.request(
        "onboard.oauth.refresh",
        buildOAuthRefreshRequest(p.provider, p.id),
      );
    } catch (err) {
      // No answer at all: signing in would need the same connection, so say
      // what happened rather than open a sign-in that cannot finish.
      setRefreshing(null);
      setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: signInNoAnswerMessage("refresh", err), ok: false } }));
      return;
    }
    try {
      if (res.ok) {
        const payload = res.payload as { expiresAt?: string };
        // A SIXTH copy of the duration rule lived here -- "valid for 8h 5m",
        // hand-rolled inside a click handler, on the same page as the cooldown
        // tag and the usage meters. Found by the guard below rather than by
        // reading, which is the whole argument for having one.
        const expiresAt = payload.expiresAt ? new Date(payload.expiresAt).getTime() : NaN;
        const timeStr = Number.isFinite(expiresAt)
          ? formatTimeUntil(expiresAt, Date.now()) || "less than a minute"
          : "8h";
        setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refreshed -- valid for ${timeStr}`, ok: true } }));
        // A test result describes the credential that existed before this
        // refresh. Keeping a failed result here makes a successful refresh look
        // broken until the operator leaves the page and comes back.
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        setTimeout(() => setRefreshMsg((prev) => { const next = { ...prev }; delete next[p.id]; return next; }), 8000);
        await loadProviders();
        return;
      }
    } finally {
      setRefreshing(null);
    }

    // The provider (or the runtime) refused the refresh: say why on the card,
    // where it stays until dismissed, and open this account's sign-in with the
    // same reason above it.
    const reason = res.error?.message ?? "Arc gave no reason";
    setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refresh failed: ${reason}`, ok: false } }));
    openModal(
      setupIdForProvider(p, activeProviderDefs),
      p.id,
      `Refreshing this account failed: ${reason}. Sign in again to reconnect it.`,
    );
  }, [gw, openModal, loadProviders, activeProviderDefs]);

  const dismissRefreshMsg = useCallback((profileId: string) => {
    setRefreshMsg((prev) => { const next = { ...prev }; delete next[profileId]; return next; });
  }, []);

  const handleSyncRouter = useCallback(
    async (p: ProviderInfo, opts?: { fromRow?: boolean }) => {
      const instanceId = p.via?.connectionProfileId?.split(":")[0] ?? p.provider;
      const routerOwner = p.via?.connectionProfileId ? providers.find((row) => row.id === p.via?.connectionProfileId) : p;
      const label = p.via?.label ?? (routerOwner ? accountName(routerOwner) : providerDisplayName(instanceId));
      setSyncingRouter(instanceId);
      if (!opts?.fromRow) {
        setRefreshMsg((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
      }
      try {
        const result = await syncRouterPanel(gw, instanceId);
        invalidateProviderUsage();
        await loadProviders();
        if (result.read === "failed") {
          const msg = `Couldn't read ${label}'s accounts.`;
          if (opts?.fromRow) {
            toast.error(msg);
          } else {
            setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: msg, ok: false } }));
          }
          return;
        }
        if (opts?.fromRow) {
          toast.success(`Refreshed ${label} accounts.`);
        } else {
          setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refreshed from ${label}.`, ok: true } }));
          setTimeout(
            () =>
              setRefreshMsg((prev) => {
                const next = { ...prev };
                delete next[p.id];
                return next;
              }),
            8000,
          );
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (opts?.fromRow) {
          toast.error(`Couldn't refresh ${label}: ${reason}`);
        } else {
          setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refresh failed: ${reason}`, ok: false } }));
        }
      } finally {
        setSyncingRouter((current) => (current === instanceId ? null : current));
      }
    },
    [gw, providers, loadProviders],
  );

  // The first-run gate lets the operator in once a provider is connected; told
  // only after the last step, it does not take the dialog away mid-step.
  const announceAdded = useCallback(() => {
    onProviderAdded?.();
    // Only the first-run readiness gate needs a delayed second check, for
    // discovery-backed providers.
    if (onProviderAdded) setTimeout(onProviderAdded, 2000);
  }, [onProviderAdded]);

  // A connect or a sign-in went through: the dialog moves on to the last step
  // itself, and the page reads its accounts again.
  const handleConnected = useCallback(() => {
    // Provider tests are point-in-time results tied to the old credential.
    // OAuth reconnect can replace a credential without remounting this page,
    // so discard those results at the same boundary as the usage/account
    // snapshots. Otherwise the old structured auth error remains visible even
    // though the newly issued credential is already working.
    setTestResults({});
    setRefreshMsg({});
    void loadProviders();
    if (poolsSupported) void reloadPools();
  }, [loadProviders, poolsSupported, reloadPools]);

  const handleRenameAccount = useCallback(
    async (profileId: string, name: string) => {
      const customName = name.trim();
      const response = await gw.request("providers.setAccountName", {
        profileId,
        name: customName || null,
      });
      if (!response.ok) {
        const message = response.error?.message ?? "The connection name could not be saved.";
        toast.error(message);
        throw new Error(message);
      }

      const applyName = (provider: ProviderInfo): ProviderInfo =>
        provider.id === profileId
          ? { ...provider, customName: customName || undefined }
          : provider;
      setProviders((current) => current.map(applyName));
      setHarnessSignIns((current) =>
        current.map((entry) =>
          entry.profileId === profileId ? { ...entry, customName: customName || undefined } : entry,
        ),
      );
      invalidateProviderUsage();
      toast.success(customName ? `Connection named ${customName}.` : "Connection name removed.");
    },
    [gw],
  );

  /** Apply a standing disable, or lift it, on one account row locally. Both
   *  writes broadcast the catalogue change this page already reloads on, so
   *  this only spares the row a round-trip's worth of stale state. */
  const applyDisabledLocally = useCallback(
    (profileId: string, disabled: ProviderInfo["disabled"]) => {
      setProviders((current) =>
        current.map((p) => (p.id === profileId ? { ...p, disabled } : p)),
      );
    },
    [],
  );

  // An account's use switches ("Use in Arc", "Let my agents use it", "Unattended work", "Other people's use")
  // and router-level pause/resume.
  const [settingAccountUse, setSettingAccountUse] = useState<{ id: string; kind: AccountUseSwitch } | null>(null);
  const [pausingRouterAccount, setPausingRouterAccount] = useState<string | null>(null);
  const [routerManagementHrefs, setRouterManagementHrefs] = useState<Record<string, string>>({});

  const handleSetAccountUse = useCallback(
    async (p: ProviderInfo, kind: AccountUseSwitch, allowed: boolean) => {
      setSettingAccountUse({ id: p.id, kind });
      try {
        const { setting } = await setAccountUse(gw, { profileId: p.id, kind, allowed });
        setProviders((current) =>
          current.map((row) => {
            if (row.id !== p.id) return row;
            const prevUses = row.uses ?? {};
            const prevKind = prevUses[kind] ?? (kind === "agents" ? row.agentUse : undefined);
            if (!prevKind) return row;
            const nextKind = {
              ...prevKind,
              allowed,
              ...(setting ? { setting, setterName: undefined } : {}),
            };
            return {
              ...row,
              uses: { ...prevUses, [kind]: nextKind },
              ...(kind === "agents" ? { agentUse: nextKind } : {}),
            };
          }),
        );
        invalidateProviderUsage();
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingAccountUse(null);
      }
    },
    [gw],
  );

  const handleSetRouterPaused = useCallback(
    async (p: ProviderInfo, paused: boolean, routerLabel: string) => {
      setPausingRouterAccount(p.id);
      try {
        const res = await pauseAccountInRouter(gw, { profileId: p.id, paused });
        setProviders((current) =>
          current.map((row) =>
            row.id === p.id
              ? { ...row, routerPaused: res.paused, disabledInRouter: res.paused }
              : row,
          ),
        );
        toast.success(
          res.paused
            ? `${accountName(p)} is paused in ${routerLabel}.`
            : `${accountName(p)} is resumed in ${routerLabel}.`,
        );
        invalidateProviderUsage();
      } catch (err) {
        toast.error(`Couldn't update ${routerLabel}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPausingRouterAccount(null);
      }
    },
    [gw],
  );

  // An account's "Let my agents use it" switch (A-1127-11): the operator's own call, recorded as theirs.
  const [settingAgentUse, setSettingAgentUse] = useState<string | null>(null);
  const handleSetAgentUse = useCallback(
    async (p: ProviderInfo, allowed: boolean) => {
      if (p.uses?.agents) {
        await handleSetAccountUse(p, "agents", allowed);
        return;
      }
      setSettingAgentUse(p.id);
      try {
        const res = await gw.request("providers.setAgentUse", { profileId: p.id, allowed });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        const setting = (res.payload as { agentUse?: AgentUseView["setting"] }).agentUse;
        // The operator set it now, so an agent's name from an earlier setting no longer says who did.
        setProviders((current) =>
          current.map((row) =>
            row.id === p.id && row.agentUse
              ? { ...row, agentUse: { ...row.agentUse, allowed, ...(setting ? { setting, setterName: undefined } : {}) } }
              : row,
          ),
        );
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingAgentUse(null);
      }
    },
    [gw, handleSetAccountUse],
  );

  // Operator-only billing setting on router and custom connections (A-1129-01).
  const [settingOwnerBilling, setSettingOwnerBilling] = useState<string | null>(null);
  const [settingOwnerBillingModel, setSettingOwnerBillingModel] = useState<string | null>(null);
  const applyOwnerBillingLocally = useCallback((profileId: string, next: OwnerBillingView) => {
    setProviders((current) =>
      current.map((row) => (row.id === profileId ? { ...row, ownerBilling: next } : row)),
    );
  }, []);
  const handleSetOwnerBilling = useCallback(
    async (p: ProviderInfo, mode: OwnerBillingMode | null) => {
      setSettingOwnerBilling(p.id);
      try {
        const next = await setConnectionOwnerBilling(gw, p.id, { mode });
        applyOwnerBillingLocally(p.id, next);
        void loadProviders();
      } catch (err) {
        toast.error(`Couldn't save billing: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingOwnerBilling(null);
      }
    },
    [gw, applyOwnerBillingLocally, loadProviders],
  );
  const handleClearModelOwnerBilling = useCallback(
    async (p: ProviderInfo) => {
      setSettingOwnerBilling(p.id);
      try {
        const next = await setConnectionOwnerBilling(gw, p.id, { clearModelOverrides: true });
        applyOwnerBillingLocally(p.id, next);
        void loadProviders();
      } catch (err) {
        toast.error(`Couldn't reset model overrides: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingOwnerBilling(null);
      }
    },
    [gw, applyOwnerBillingLocally, loadProviders],
  );
  const handleSetModelOwnerBilling = useCallback(
    async (p: ProviderInfo, modelId: string, mode: OwnerBillingMode | null) => {
      setSettingOwnerBillingModel(modelId);
      try {
        const next = await setModelOwnerBilling(gw, p.id, modelId, mode);
        applyOwnerBillingLocally(p.id, next);
        void loadProviders();
      } catch (err) {
        toast.error(`Couldn't save model billing: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingOwnerBillingModel(null);
      }
    },
    [gw, applyOwnerBillingLocally, loadProviders],
  );

  const handleDisableAccount = useCallback(
    async (p: ProviderInfo, durationMs?: number) => {
      setDisablingAccount(p.id);
      try {
        const res = await gw.request("providers.setAccountDisabled", {
          profileId: p.id,
          // Omitted entirely, not sent as undefined: the schema forbids
          // unknown/extra properties and "permanent" IS the absent duration.
          ...(durationMs === undefined ? {} : { durationMs }),
        });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        const { until } = res.payload as { until: number | null };
        applyDisabledLocally(p.id, { until, setAt: Date.now() });
        toast.success(
          until === null
            ? `${providerDisplayName(p.provider)} is off until you turn it back on.`
            : `${providerDisplayName(p.provider)} is off until ${formatAvailabilityUntil(until)}.`,
        );
      } catch (err) {
        toast.error(
          `Couldn't turn off ${providerDisplayName(p.provider)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setDisablingAccount(null);
      }
    },
    [gw, applyDisabledLocally],
  );

  /**
   * The provider-level switch (operator: "a provider level switch ... make it
   * a switch?"). First UI caller of `providers.setEnabled`, which has existed
   * RPC-only -- which is why the operator had never seen such a control.
   *
   * SHIPS WITH ENFORCEMENT, deliberately. Routing has honoured this bit since
   * 25743a4e2, but until #488's open half lands nothing on the explicit
   * dispatch path reads the providers store, so a pinned or hand-picked model
   * still answers. A switch must not exist ahead of that, so this
   * control lands in the same increment as the admission gate and says plain
   * "Off" because by then it is simply true.
   */
  const handleToggleProvider = useCallback(
    async (p: ProviderInfo, nextEnabled: boolean) => {
      const { provider } = p;
      // The id the switch is saved under: an environment key's row shows its own spelling ("gemini" for "google").
      const key = accountServiceKey(p);
      setSwitchingProvider(key);
      try {
        const res = await gw.request("providers.setEnabled", { id: key, enabled: nextEnabled });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        // Optimistic: the runtime broadcasts config.changed, which re-runs
        // fetchProviders, but the switch should not lag a round trip.
        setProviders((prev) =>
          prev.map((row) =>
            accountServiceKey(row) === key ? { ...row, providerSwitchedOff: !nextEnabled } : row,
          ),
        );
        toast.success(
          nextEnabled
            ? `${providerDisplayName(provider)} is back on.`
            : `${providerDisplayName(provider)} is off.`,
        );
      } catch (err) {
        toast.error(
          `Couldn't switch ${providerDisplayName(provider)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setSwitchingProvider(null);
      }
    },
    [gw],
  );

  const handleReEnableAccount = useCallback(
    async (p: ProviderInfo) => {
      setDisablingAccount(p.id);
      try {
        const res = await gw.request("providers.clearAccountDisabled", { profileId: p.id });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        applyDisabledLocally(p.id, undefined);
        toast.success(`${providerDisplayName(p.provider)} is back on.`);
      } catch (err) {
        toast.error(
          `Couldn't turn ${providerDisplayName(p.provider)} back on: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setDisablingAccount(null);
      }
    },
    [gw, applyDisabledLocally],
  );

  // A timed disable ends by derivation, so nothing tells this page when the
  // moment arrives: no sweep, no event, and (unlike cooldowns) no poll whose
  // re-render would incidentally refresh the tag. Without this the row would
  // still read "Disabled until 14:00" at half past -- exactly the kind of
  // surface that lies about why an account is off. Re-render once at the
  // nearest deadline; the effect then re-arms for the one after it.
  const [disableExpiryTick, setDisableExpiryTick] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const nextExpiry = providers
      .map((p) => p.disabled?.until)
      .filter((until): until is number => typeof until === "number" && until > now)
      .sort((a, b) => a - b)[0];
    if (nextExpiry === undefined) return;
    const timer = setTimeout(() => setDisableExpiryTick((n) => n + 1), nextExpiry - now + 1_000);
    return () => clearTimeout(timer);
  }, [providers, disableExpiryTick]);

  const hasAnyWeekBar = orderedProviders.some((row) => {
    const machine = row.machineSignIn;
    if (machine) {
      const mUsage = machineSignInUsage(providerUsage?.providers, { profileId: row.id, nodeId: machine.nodeId });
      return Boolean(mUsage && machineWeekWindow(mUsage.windows ?? []));
    }
    return Boolean(
      accountRowUsageWindow(providerUsage?.providers?.find((snap) => snap.profileId === row.id)?.windows),
    );
  });

  const accountStatusOf = (p: ProviderInfo) => {
    const notUsedInArc = isAccountNotUsedInArc(p.uses);
    const operatorDisabled = standingOperatorDisable(p);
    const extensionNotInstalled = p.extensionStatus === "extension_not_installed";
    const extensionRetired = extensionNotInstalled && p.extensionRetired === true;
    const routerPaused = p.routerPaused === true;
    const routerSwitchedOff = !operatorDisabled && !extensionNotInstalled && (routerPaused || p.disabledInRouter === true);
    const suspendedByProvider = !operatorDisabled && !extensionNotInstalled ? (p.suspendedByProvider ?? null) : null;
    const routerNotServing = !operatorDisabled && !extensionNotInstalled && !routerSwitchedOff && p.notServing === true;
    const providerSwitchedOff = p.providerSwitchedOff === true;
    const usageSnap = providerUsage?.providers?.find((snap) => snap.profileId === p.id);
    const externalCooldown =
      usageSnap?.externalCooldown && usageSnap.externalCooldown.until > nowMs
        ? {
            reason: usageSnap.externalCooldown.reason ?? "rate_limit",
            until: usageSnap.externalCooldown.until,
          }
        : null;
    const effectiveCooldown = extensionNotInstalled || notUsedInArc ? null : (cooldowns[p.id] ?? externalCooldown);
    const usageErrorIssue =
      usageSnap?.status === "error"
        ? {
            reason: "unknown" as const,
            title: "Account unavailable",
            message: usageSnap.error?.trim() || "This account is currently unavailable.",
          }
        : undefined;
    const rawAccountIssue = accountIssues[p.id] ?? usageErrorIssue;
    const accountIssue =
      notUsedInArc ||
      extensionNotInstalled ||
      signedOutAccounts[p.id] ||
      operatorDisabled ||
      suspendedByProvider ||
      routerSwitchedOff ||
      routerNotServing ||
      providerSwitchedOff
        ? undefined
        : rawAccountIssue;
    const cooldownSaysIt =
      !!effectiveCooldown &&
      !operatorDisabled &&
      (accountIssue?.reason === "rate_limit" || accountIssue?.reason === "overloaded");
    const answer = usedFor[p.id];
    const stepOffered =
      !notUsedInArc &&
      !extensionNotInstalled &&
      p.source === "profile" &&
      (p.placeStepOpen === true || answer?.stepOpen === true);
    const onlyWhenPicked =
      !notUsedInArc &&
      !operatorDisabled &&
      !extensionNotInstalled &&
      !suspendedByProvider &&
      !routerSwitchedOff &&
      !routerNotServing &&
      !providerSwitchedOff &&
      !signedOutAccounts[p.id] &&
      !stepOffered &&
      !effectiveCooldown &&
      !answer?.rows.some((r) => r.planInUse) &&
      (p.routable === false ||
        p.place === "not_routable" ||
        (answer !== undefined && answer.rows.length > 0 && answer.rows.every((r) => !r.routable)));
    return {
      notUsedInArc,
      operatorDisabled,
      extensionNotInstalled,
      extensionRetired,
      suspendedByProvider,
      routerPaused,
      routerSwitchedOff,
      routerNotServing,
      providerSwitchedOff,
      effectiveCooldown,
      routerSignInFailed: undefined,
      accountIssue: cooldownSaysIt ? undefined : accountIssue,
      stepOffered,
      onlyWhenPicked,
    };
  };

  /**
   * One account's uniform flat row controls: abnormal status pill, honest billing
   * chip, and fixed-width weekly usage bar. All per-account actions, rename, Used
   * for switches, and Agent access live in the floating two-column Account Detail
   * modal opened by clicking the row.
   */
  const accountRowParts = (p: ProviderInfo) => {
    const providerName = providerDisplayName(p.provider);
    const {
      notUsedInArc,
      operatorDisabled,
      extensionNotInstalled,
      extensionRetired,
      suspendedByProvider,
      routerPaused,
      routerSwitchedOff,
      routerNotServing,
      providerSwitchedOff,
      effectiveCooldown,
      routerSignInFailed,
      accountIssue,
      stepOffered,
    } = accountStatusOf(p);
    const ownBilling = extensionRetired ? undefined : billingPhraseForAccount(p);

    const machine = p.machineSignIn;
    const machineUsage = machine
      ? machineSignInUsage(providerUsage?.providers, { profileId: p.id, nodeId: machine.nodeId })
      : undefined;
    const machineComputer = machine ? computerOf(machine, machineUsage) : "";
    const machineWeek = machineUsage ? machineWeekWindow(machineUsage.windows ?? []) : undefined;
    const weekWindow =
      machine || notUsedInArc
        ? undefined
        : accountRowUsageWindow(providerUsage?.providers?.find((snap) => snap.profileId === p.id)?.windows);

    const lastSignInText =
      p.lastSignIn && dismissedSignIns[p.id] !== p.lastSignIn.at ? describeLastSignIn(p.lastSignIn) : undefined;

    const statusBadge =
      machine && !operatorDisabled && !extensionNotInstalled ? (
        <MachineSignInStatusChip status={machine.status} computer={machineComputer} />
      ) : (
        <AccountStatusBadge
          profileId={p.id}
          notUsedInArc={notUsedInArc}
          operatorDisabled={operatorDisabled}
          extensionNotInstalled={extensionNotInstalled}
          extensionRetired={extensionRetired}
          keyNeverUsed={p.keyNeverUsed}
          missingExtensionHint={p.missingExtensionHint}
          suspendedByProvider={suspendedByProvider}
          providerName={providerName}
          routerPaused={routerPaused}
          routerSwitchedOff={routerSwitchedOff}
          routerNotServing={routerNotServing}
          routerUnreachable={p.routerDown === true}
          providerSwitchedOff={providerSwitchedOff}
          needsAddress={!isViaAccount(p) && p.needsAddress}
          signedOut={!extensionNotInstalled && !suspendedByProvider && Boolean(signedOutAccounts[p.id])}
          stepOffered={stepOffered}
          cooldown={effectiveCooldown}
          accountIssue={accountIssue}
          lastSignInFailed={extensionNotInstalled ? undefined : (lastSignInText ?? routerSignInFailed)}
          nowMs={nowMs}
          formatRemaining={formatCooldownRemaining}
        />
      );

    const controls = (
      <div
        className="flex cursor-pointer flex-wrap items-center justify-end gap-2"
        onClick={() => openAccountWindow(p.id)}
      >
        {providerSwitchedOff && switchOnWarningLine(p) ? (
          <span className="max-w-full text-balance text-xs leading-snug text-muted-foreground sm:max-w-[20rem] sm:text-right">
            {switchOnWarningLine(p)}
          </span>
        ) : null}
        {providerSwitchedOff ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={switchingProvider === accountServiceKey(p)}
            onClick={(e) => {
              e.stopPropagation();
              void handleToggleProvider(p, true);
            }}
            className="h-8 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
            title={`You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run.`}
          >
            {`Switch ${providerName} on`}
          </Button>
        ) : null}

        {statusBadge}

        {notUsedInArc || extensionRetired ? null : <LimitResetMark profileId={p.id} nowMs={nowMs} />}

        {ownBilling ? <BillingChip phrase={ownBilling} /> : null}

        {machineWeek ? (
          <div className="flex shrink-0 items-center justify-end sm:w-[6.25rem]">
            <MachineWeekLeftBar window={machineWeek} />
          </div>
        ) : weekWindow ? (
          <>
            <span className="inline-flex shrink-0 text-xs tabular-nums text-muted-foreground sm:hidden">
              {Math.round(weekWindow.usedPercent)}% wk
            </span>
            <span
              className="hidden w-[6.25rem] shrink-0 items-center justify-end gap-2 sm:inline-flex"
              title={`${weekWindow.label}: ${Math.round(weekWindow.usedPercent)}% used`}
            >
              <span
                className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted dark:bg-input"
                role="meter"
                aria-label={`${weekWindow.label} usage: ${Math.round(weekWindow.usedPercent)}% used`}
                aria-valuenow={Math.round(weekWindow.usedPercent)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span
                  className={`block h-full rounded-full ${usageBarColor(weekWindow.usedPercent)}`}
                  style={{ width: `${Math.max(0, Math.min(100, weekWindow.usedPercent))}%` }}
                />
              </span>
              <span className="w-8 text-right text-xs tabular-nums text-muted-foreground">
                {Math.round(weekWindow.usedPercent)}%
              </span>
            </span>
          </>
        ) : hasAnyWeekBar ? (
          <span className="hidden w-[6.25rem] shrink-0 sm:block" aria-hidden="true" />
        ) : null}

        {multiPool && activePool ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={(event) => {
              event.stopPropagation();
              openRemoveAsk(p.id);
            }}
            data-row-remove-from-pool={p.id}
            className="h-7 shrink-0 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:min-h-11"
          >
            Remove from this pool
          </Button>
        ) : null}
      </div>
    );

    const footer = extensionRetired ? (
      <div
        data-retired-account-footer={p.id}
        className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <Notice tone="warning" compact className="min-w-0 flex-1" data-extension-retired-notice={p.id}>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{p.missingExtensionHint?.trim() || `${providerName} is no longer supported.`}</NoticeText>
        </Notice>
        {!isViaAccount(p) ? (
          <button
            type="button"
            disabled={removing === p.id}
            onClick={(e) => {
              e.stopPropagation();
              openDisconnectAsk(p.id);
            }}
            data-retired-account-remove={p.id}
            className="inline-flex h-8 shrink-0 items-center rounded-full border border-destructive/30 bg-card px-3.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
          >
            {removing === p.id ? "Removing…" : "Remove"}
          </button>
        ) : null}
      </div>
    ) : undefined;

    return { controls, ...(footer ? { footer } : {}) };
  };

  const rowParts = new Map(visibleProviders.map((row) => [row.id, accountRowParts(row)]));
  const unpooledProfileIdSet = useMemo(() => new Set(unpooledProfileIds), [unpooledProfileIds]);

  const unpooledAccounts: UnpooledAccountItem[] = useMemo(() => {
    if (!poolsSupported || pools.length <= 1 || unpooledProfileIds.length === 0) return [];
    const accountById = new Map(accountEntries.map((row) => [row.id, row]));
    const items: UnpooledAccountItem[] = [];
    for (const id of unpooledProfileIds) {
      if (pendingAddedAccountIds.has(id)) continue;
      const row = accountById.get(id);
      if (!row) continue;
      const usageObs = usagePlanObservationForRow(row, providerUsage?.providers);
      items.push({
        id: row.id,
        name: disambiguatedAccountNames[row.id] ?? accountName(row),
        logoId: accountServiceLogoId(row),
        tag: accountRowTag(row, {
          routerLabel: routerNameFor(row),
          usagePlan: usageObs.plan,
          usagePlanObservedAt: usageObs.observedAt,
        }),
        isRouterCopy: isViaAccount(row),
      });
    }
    return items;
  }, [
    poolsSupported,
    pools.length,
    unpooledProfileIds,
    pendingAddedAccountIds,
    accountEntries,
    providerUsage?.providers,
    disambiguatedAccountNames,
    routerNameFor,
  ]);

  const handleAddUnpooledAccount = useCallback(
    async (accountId: string, poolId: string) => {
      const targetPool = pools.find((pool) => pool.id === poolId);
      if (!targetPool) {
        throw new Error("That pool is no longer available.");
      }
      if (targetPool.revision === null) {
        throw new Error(`${targetPool.name} needs repair before saving.`);
      }
      const row = providerById.get(accountId);
      const label = row ? (disambiguatedAccountNames[row.id] ?? accountName(row)) : accountId;
      const attempt: PoolAttemptedEdit = {
        kind: "add-account",
        accountId,
        accountLabel: label,
        fromUnpooled: true,
      };
      enqueueEdit(targetPool, attempt);
    },
    [pools, providerById, disambiguatedAccountNames, enqueueEdit],
  );

  const handleAddExistingToPool = useCallback(
    (accountId: string) => {
      if (!activeSavedPool) return;
      const row = providerById.get(accountId);
      const label = row ? (disambiguatedAccountNames[row.id] ?? accountName(row)) : accountId;
      const attempt: PoolAttemptedEdit = {
        kind: "add-account",
        accountId,
        accountLabel: label,
      };
      enqueueEdit(activeSavedPool, attempt);
    },
    [activeSavedPool, providerById, disambiguatedAccountNames, enqueueEdit],
  );

  // Connected accounts not yet in the active pool (regular accounts AND router connections, per #1271).
  const availableToAdd: PoolAddableAccount[] = useMemo(() => {
    if (!activePool) return [];
    const inPool = new Set(activePool.accountOrder);
    const items: PoolAddableAccount[] = [];
    for (const row of accountEntries) {
      if (inPool.has(row.id)) continue;
      const usageObs = usagePlanObservationForRow(row, providerUsage?.providers);
      const st = accountStatusOf(row);
      items.push({
        id: row.id,
        name: disambiguatedAccountNames[row.id] ?? accountName(row),
        logoId: accountServiceLogoId(row),
        tag: accountRowTag(row, {
          routerLabel: routerNameFor(row),
          usagePlan: usageObs.plan,
          usagePlanObservedAt: usageObs.observedAt,
        }),
        unpooled: unpooledProfileIdSet.has(row.id),
        billing: billingPhraseForAccount(row),
        status: {
          notUsedInArc: st.notUsedInArc,
          operatorDisabled: st.operatorDisabled,
          extensionNotInstalled: st.extensionNotInstalled,
          extensionRetired: st.extensionRetired,
          keyNeverUsed: row.keyNeverUsed,
          missingExtensionHint: row.missingExtensionHint,
          suspendedByProvider: st.suspendedByProvider,
          providerName: providerDisplayName(row.provider),
          routerPaused: st.routerPaused,
          routerSwitchedOff: st.routerSwitchedOff,
          routerNotServing: st.routerNotServing,
          routerUnreachable: row.routerDown === true,
          providerSwitchedOff: st.providerSwitchedOff,
          needsAddress: !isViaAccount(row) && row.needsAddress,
          signedOut: !st.extensionNotInstalled && Boolean(signedOutAccounts[row.id]),
          stepOffered: st.stepOffered,
          onlyWhenPicked: st.onlyWhenPicked,
          cooldown: st.effectiveCooldown,
          accountIssue: st.accountIssue,
        },
      });
    }
    for (const router of routerConnections) {
      if (inPool.has(router.id)) continue;
      const st = accountStatusOf(router);
      const host = router.baseUrl?.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      items.push({
        id: router.id,
        name: accountName(router),
        logoId: accountServiceLogoId(router),
        tag: host ? `Router · ${host}` : "Router",
        unpooled: unpooledProfileIdSet.has(router.id),
        billing: billingPhraseForAccount(router),
        status: {
          notUsedInArc: st.notUsedInArc,
          operatorDisabled: st.operatorDisabled,
          extensionNotInstalled: st.extensionNotInstalled,
          extensionRetired: st.extensionRetired,
          missingExtensionHint: router.missingExtensionHint,
          suspendedByProvider: st.suspendedByProvider,
          providerName: providerDisplayName(router.provider),
          routerPaused: st.routerPaused,
          routerSwitchedOff: st.routerSwitchedOff,
          routerNotServing: st.routerNotServing,
          routerUnreachable: router.routerDown === true,
          providerSwitchedOff: st.providerSwitchedOff,
          needsAddress: router.needsAddress,
          signedOut: !st.extensionNotInstalled && Boolean(signedOutAccounts[router.id]),
          stepOffered: st.stepOffered,
          onlyWhenPicked: st.onlyWhenPicked,
          cooldown: st.effectiveCooldown,
          accountIssue: st.accountIssue,
        },
      });
    }
    return [
      ...items.filter((item) => item.unpooled),
      ...items.filter((item) => !item.unpooled),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountStatusOf reads current render state
  }, [activePool, accountEntries, routerConnections, providerUsage?.providers, routerNameFor, billingPhraseForAccount, cooldowns, accountIssues, signedOutAccounts, usedFor, nowMs, unpooledProfileIdSet, disambiguatedAccountNames]);
  const routerConnectionCards: RouterConnectionCardItem[] = useMemo(
    () =>
      routerConnections.map((router) => {
        const syncedCount = accountEntries.filter(
          (row) => row.via?.connectionProfileId === router.id,
        ).length;
        const usedForRows = usedFor[router.id]?.rows ?? [];
        const unpinnedPoolOn =
          usedForRows.length > 0 ? usedForRows.some((entry) => entry.routable) : undefined;
        const chatOn =
          usedForRows.length > 0 ? usedForRows.some((entry) => entry.kind === "chat" && entry.routable) : undefined;
        const st = accountStatusOf(router);
        return {
          id: router.id,
          provider: router.provider,
          name: accountName(router),
          baseUrl: router.baseUrl,
          syncedCount,
          needsAddress: router.needsAddress === true,
          notUsedInArc: isAccountNotUsedInArc(router.uses),
          providerSwitchedOff: router.providerSwitchedOff === true,
          switchOnCanBill: router.switchOnCanBill !== undefined,
          switchOnEndsTrial: router.switchOnEndsTrial === true,
          switchingOn: switchingProvider === accountServiceKey(router),
          operatorDisabled: Boolean(standingOperatorDisable(router)),
          unreachable: router.routerDown === true || accountIssues[router.id]?.reason === "unknown",
          ...(router.routerManagementHeldUntil !== undefined
            ? { managementHeldUntil: router.routerManagementHeldUntil }
            : {}),
          unpinnedPoolOn,
          stepOffered: st.stepOffered,
          chatOn,
          syncing: syncingRouter === router.provider,
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- accountStatusOf reads current render state
    [routerConnections, accountEntries, usedFor, accountIssues, syncingRouter, switchingProvider, cooldowns, signedOutAccounts, nowMs],
  );
  const detailProvider = detailProviderId ? (providers.find((row) => row.id === detailProviderId) ?? null) : null;
  const detailRouterInstanceId = detailProvider?.via?.connectionProfileId?.split(":")[0];

  useEffect(() => {
    let active = true;
    if (!detailRouterInstanceId || !ROUTER_INSTANCE_ID_RE.test(detailRouterInstanceId)) return undefined;
    if (routerManagementHrefs[detailRouterInstanceId]) return undefined;
    void getRouterPanelStatus(gw, detailRouterInstanceId)
      .then((panel) => {
        if (!active) return;
        const direct = isRouterManagementLink(panel.links?.management, "") ? panel.links?.management : undefined;
        const href = panel.ready ? routerPanelLaunchPath(detailRouterInstanceId) : direct;
        if (href) {
          setRouterManagementHrefs((prev) => ({ ...prev, [detailRouterInstanceId]: href }));
        }
      })
      .catch(() => {
        /* management link stays omitted when panel status cannot be read */
      });
    return () => {
      active = false;
    };
  }, [gw, detailRouterInstanceId, routerManagementHrefs]);

  const machineOverlapEntries = useMemo(
    () =>
      providers
        .filter((row) => Boolean(row.machineSignIn))
        .map((row) => {
          const machineUsage = row.machineSignIn
            ? machineSignInUsage(providerUsage?.providers, { profileId: row.id, nodeId: row.machineSignIn.nodeId })
            : undefined;
          return {
            provider: row.provider,
            email: row.machineSignIn?.email ?? row.account?.email,
            computerName: row.machineSignIn ? computerOf(row.machineSignIn, machineUsage) : undefined,
          };
        }),
    [providers, providerUsage?.providers],
  );

  const detailModalProps = (() => {
    if (!detailProvider) return null;
    const p = detailProvider;
    const providerName = providerDisplayName(p.provider);
    const name = accountName(p);
    const isVia = isViaAccount(p);
    const routerOwnerId = p.via?.connectionProfileId;
    const routerOwner = routerOwnerId ? providers.find((row) => row.id === routerOwnerId) : undefined;
    const routerName = p.via?.label ?? (routerOwner ? accountName(routerOwner) : providerName);
    const {
      notUsedInArc,
      operatorDisabled,
      extensionNotInstalled,
      extensionRetired,
      suspendedByProvider,
      routerPaused,
      routerSwitchedOff,
      routerNotServing,
      providerSwitchedOff,
      effectiveCooldown,
      routerSignInFailed,
      accountIssue,
      stepOffered,
    } = accountStatusOf(p);
    const machine = p.machineSignIn;
    const machineUsage = machine
      ? machineSignInUsage(providerUsage?.providers, { profileId: p.id, nodeId: machine.nodeId })
      : undefined;
    const machineComputer = machine ? computerOf(machine, machineUsage) : "";
    const answer = usedFor[p.id];
    const rawTest = testResults[p.id];
    const testState: AccountDetailActions["test"] =
      !rawTest || rawTest.status === "idle"
        ? { status: "idle" }
        : rawTest.status === "testing"
          ? { status: "testing" }
          : rawTest.status === "ok"
            ? { status: "ok", line: rawTest.line ?? "" }
            : {
                status: "fail",
                title: rawTest.title,
                error: rawTest.error,
                method: rawTest.method,
                issue: rawTest.issue,
              };
    const lastSignInText =
      p.lastSignIn && dismissedSignIns[p.id] !== p.lastSignIn.at ? describeLastSignIn(p.lastSignIn) : undefined;

    const statusBadge =
      machine && !operatorDisabled && !extensionNotInstalled ? (
        <MachineSignInStatusChip status={machine.status} computer={machineComputer} />
      ) : (
        <AccountStatusBadge
          profileId={p.id}
          notUsedInArc={notUsedInArc}
          operatorDisabled={operatorDisabled}
          extensionNotInstalled={extensionNotInstalled}
          extensionRetired={extensionRetired}
          keyNeverUsed={p.keyNeverUsed}
          missingExtensionHint={p.missingExtensionHint}
          suspendedByProvider={suspendedByProvider}
          providerName={providerName}
          routerPaused={routerPaused}
          routerSwitchedOff={routerSwitchedOff}
          routerNotServing={routerNotServing}
          routerUnreachable={p.routerDown === true}
          providerSwitchedOff={providerSwitchedOff}
          needsAddress={!isVia && p.needsAddress}
          signedOut={!extensionNotInstalled && !suspendedByProvider && Boolean(signedOutAccounts[p.id])}
          stepOffered={stepOffered}
          cooldown={effectiveCooldown}
          accountIssue={accountIssue}
          lastSignInFailed={extensionNotInstalled ? undefined : (lastSignInText ?? routerSignInFailed)}
          nowMs={nowMs}
          compact
          alwaysShowText
          formatRemaining={formatCooldownRemaining}
        />
      );

    const isRouterOwnRow = isRouterConnectionRow(p);
    const canRouterSync =
      !providerSwitchedOff &&
      !extensionNotInstalled &&
      (isVia || (isRouterOwnRow && p.source === "profile" && !p.needsAddress));

    const activeRouterHold = routerHolds[p.id] ?? null;
    const detailSignedOut = !extensionNotInstalled && !suspendedByProvider && Boolean(signedOutAccounts[p.id]);
    const routerSignIn =
      isVia && detailSignedOut && detailRouterInstanceId && ROUTER_INSTANCE_ID_RE.test(detailRouterInstanceId)
        ? {
            href: routerPanelLaunchPath(detailRouterInstanceId),
            routerLabel: routerName,
            accountName: p.account?.email?.trim() || p.via?.prefix?.trim() || undefined,
          }
        : undefined;
    const actions: AccountDetailActions = {
      profileId: p.id,
      providerName,
      accountName: name,
      isMachine: Boolean(machine),
      isOAuth: p.type === "oauth",
      notUsedInArc,
      extensionNotInstalled,
      extensionRetired,
      keyNeverUsed: p.keyNeverUsed,
      missingExtensionHint: p.missingExtensionHint,
      managedInLabel: p.via?.label,
      providerSwitchedOff,
      switchingProvider: switchingProvider === accountServiceKey(p),
      switchOnBillLine: switchOnBillLine(p),
      switchOnEndsTrial: p.switchOnEndsTrial === true,
      onTurnProviderOn: providerSwitchedOff ? () => void handleToggleProvider(p, true) : undefined,
      migratable: Boolean(p.migratable),
      migrating: migrating === p.id,
      onMigrate: p.migratable ? () => setMigrateAsk(p) : undefined,
      canDisable: p.source === "profile",
      operatorDisabled: Boolean(operatorDisabled),
      disabling: disablingAccount === p.id,
      onTurnOff: p.source === "profile" ? (ms) => void handleDisableAccount(p, ms) : undefined,
      onTurnBackOn: operatorDisabled ? () => void handleReEnableAccount(p) : undefined,
      suspendedByProvider,
      signedOut: detailSignedOut,
      managedByPlayerOne: isPlayerOneTrialProvider(p.provider),
      routerSignIn,
      onSignInAgain:
        !isVia && detailSignedOut ? () => openModal(setupIdForProvider(p, activeProviderDefs), p.id) : undefined,
      cooldownDescription: effectiveCooldown
        ? accountCooldownDescription(effectiveCooldown, nowMs)
        : undefined,
      clearingCooldown: clearingCooldown === p.id,
      onClearCooldown: effectiveCooldown ? () => void handleClearCooldown(p, false) : undefined,
      routerHold: activeRouterHold,
      onConfirmRouterHoldClear: activeRouterHold?.requiresConfirm
        ? () => void handleClearCooldown(p, true)
        : undefined,
      onDismissRouterHold: activeRouterHold
        ? () =>
            setRouterHolds((prev) => {
              const next = { ...prev };
              delete next[p.id];
              return next;
            })
        : undefined,
      nowMs,
      test: testState,
      activeIssueTitle: accountIssue?.title,
      onTest: !machine ? () => void handleTest(p) : undefined,
      refreshing:
        p.type === "oauth" && !isVia
          ? refreshing === p.id
          : syncingRouter === (p.via?.connectionProfileId?.split(":")[0] ?? p.provider),
      onRefresh:
        p.type === "oauth" && !isVia
          ? () => void handleRefresh(p)
          : canRouterSync
            ? () => void handleSyncRouter(p)
            : undefined,
      refreshTitle:
        (isVia || p.type !== "oauth") && canRouterSync ? `Refresh accounts and status from ${routerName}.` : undefined,
      refreshMsg: refreshMsg[p.id],
      onDismissRefreshMsg: () => dismissRefreshMsg(p.id),
      lastSignInText,
      onDismissLastSignIn: p.lastSignIn ? () => dismissLastSignIn(p.id, p.lastSignIn!.at) : undefined,
      needsAddress: Boolean(!isVia && p.needsAddress && p.source === "profile"),
      onSetAddress: !isVia && p.needsAddress && p.source === "profile" ? () => openAddress(p) : undefined,
      stepOffered,
      stepOfferedChatOff: answer ? answer.rows.some((row) => row.kind === "chat" && !usedByItself(row)) : true,
      // With the plan question open the window asks it itself, and the last step can't be confirmed without it.
      onChooseUsedFor: stepOffered && !planUnanswered(p, answer) ? () => openStep(p) : undefined,
      removing: removing === p.id,
      poolName: poolsSupported && activePool ? activePool.name : undefined,
      // The bill line's Show also opens accounts the open pool doesn't hold.
      onRemoveFromPool:
        !isVia && poolsSupported && activePool?.accountOrder.includes(p.id) ? () => openRemoveAsk(p.id) : undefined,
      onDisconnectClick: !isVia ? () => openDisconnectAsk(p.id) : undefined,
      disconnecting: removing === p.id,
    };

    const machineContent = machine ? (
      <div className="space-y-2">
        <MachineSignInIdentity row={machine} plan={machine.plan ?? machineUsage?.plan} computer={machineComputer} />
        <MachineSignInFooter
          profileId={p.id}
          accountName={name}
          status={machine.status}
          computer={machineComputer}
          windows={machineUsage?.windows ?? []}
          onlyHarness={answer?.onlyHarness}
        />
      </div>
    ) : undefined;

    const usedForProp =
      (answer && answer.rows.length > 0) || machineContent
        ? {
            answer: answer ?? { profileId: p.id, stepOpen: false, rows: [] },
            accountName: name,
            biller: providerName,
            nameOf: nameOfAccount,
            meaningIndexUsesEmbedding: meaningIndexUsesProvider(purposes.purposes?.purposes?.embedding?.lists, p.provider),
            onSwitch:
              answer && answer.rows.length > 0
                ? (kind: RoutingKind, place: AccountPlace, shown?: UsedForShownBilling) =>
                    switchUse(p, kind, place, shown, name)
                : undefined,
            onConfirmPlan: answer ? (places: UsedForPlaces, plan: PlanAnswerGiven) => confirmPlan(p, places, plan) : undefined,
            machineContent,
          }
        : undefined;

    const usageObs = usagePlanObservationForRow(p, providerUsage?.providers);
    const planTier = accountPlan(p, { usagePlan: usageObs.plan, usagePlanObservedAt: usageObs.observedAt }).name;
    const planObservedAt = machine
      ? (machine.planAt ?? machineUsage?.planObservedAt)
      : (usageObs.observedAt ?? p.account?.fetchedAt);

    const overlapComputers = matchingMachineComputers({
      provider: p.provider,
      email: p.account?.email,
      arcUseDefault: p.uses?.arc?.default,
      machineRows: machineOverlapEntries,
    });
    const appNameForMachine = answer?.onlyHarness ? onlyHarnessLabel(answer.onlyHarness) : providerName;
    const machineOverlapLine = buildMachineOverlapLine(appNameForMachine, overlapComputers);
    const machineOnlyLine = machine
      ? `Used only by ${appNameForMachine}${machineComputer ? ` on ${machineComputer}` : ""}`
      : undefined;
    const routerCopy = isVia
      ? {
          routerLabel: routerName,
          managementHref: detailRouterInstanceId ? routerManagementHrefs[detailRouterInstanceId] : undefined,
          routerPaused: routerPaused || p.disabledInRouter === true,
          pausing: pausingRouterAccount === p.id,
          onSetRouterPaused: (paused: boolean) => void handleSetRouterPaused(p, paused, routerName),
        }
      : undefined;

    return {
      p,
      providerName,
      routerName,
      planTier,
      planObservedAt,
      statusBadge,
      actions,
      usedForProp,
      machineOnlyLine,
      machineOverlapLine,
      routerCopy,
    };
  })();

  return (
    // No card wrapper: this section IS the Accounts page body, so a card here
    // was a container inside the page container. `embedded` now only marks the
    // in-modal use, which already sits on its own surface.
    <div className="space-y-4">
      {/* The top line: what can add to a bill, and any kind nothing is used
          for automatically (routing experience, section 05). */}
      {!loading && !showFirstProviderCard ? (
        <ProvidersBillLine
          accounts={billLineAccounts}
          quietKinds={quietKinds}
          onShow={showAccount}
          complete={usedForComplete && !activeUsedForAnswers.some((answer) => answer.rows.some((row) => row.harnessUnread))}
        />
      ) : null}

      {/* Compact Routers connection block at top (only when a router is connected) */}
      {!loading && routerConnectionCards.length > 0 ? (
        <RoutersConnectionBlock
          routers={routerConnectionCards}
          onSync={(routerId) => {
            const target = routerConnections.find((r) => r.id === routerId);
            if (target) void handleSyncRouter(target, { fromRow: true });
          }}
          onOpenSettings={(routerId) => openDetail(routerId)}
          onSwitchOn={(routerId) => {
            const target = routerConnections.find((r) => r.id === routerId);
            if (target) void handleToggleProvider(target, true);
          }}
          onFinishSetup={(routerId) => {
            const target = routerConnections.find((r) => r.id === routerId);
            if (target) openStep(target);
          }}
          flat={flat}
        />
      ) : null}

      {/* Pool selector tabs (hidden when only Default Pool exists — zero pool clutter) */}
      {!loading && !embedded && hasManagedProviders ? (
        <PoolHeaderStrip
          pools={displayPools}
          activePoolId={activePool?.id ?? defaultPoolId}
          onSelectPool={selectPool}
          onNewPool={openCreatePoolModal}
        />
      ) : null}

      {/* Current providers list + open pool tab editor */}
      {loading ? (
        // The lists' own loader: the space is held and the skeleton joins after
        // 300 ms, so a fast load never flashes one.
        <RoutingList rows={[]} line={false} loading onChange={() => {}} />
      ) : showFirstProviderCard ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-dashed border-border bg-gradient-to-b from-muted/40 to-transparent px-6 py-10 text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 ring-1 ring-primary/15">
              <Zap className="h-7 w-7 text-primary" />
            </div>
            <h3 className="text-sm font-semibold text-foreground">Connect your first provider</h3>
            {quickAddProviders.length > 0 ? (
              <>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                  Agents need a model provider to think. Subscriptions cost 5-10x less than
                  API keys, so start with one of these:
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5" data-quick-add-providers>
                  {quickAddProviders.map((q) => (
                    <button
                      key={q.setupId}
                      onClick={() => openModal(q.setupId)}
                      className="flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md"
                    >
                      <ProviderLogo providerId={q.logo} name={q.name} className="h-5 w-5 rounded" />
                      {q.name}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => openModal()}
                  className="mt-5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  Or browse all providers →
                </button>
              </>
            ) : (
              <>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                  Agents need a model provider to think. Connect any installed provider to get started.
                </p>
                <button
                  onClick={() => openModal()}
                  className="mt-5 inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md"
                >
                  Browse installed providers →
                </button>
              </>
            )}
          </div>
          {!embedded ? (
            harnessSignIns.length > 0 || activePool?.harnessSignInRefsError ? (
              <HarnessSignInsSection
                signIns={harnessSignIns}
                quotaByKey={harnessQuotaByKey}
                usageSnapshots={providerUsage?.providers ?? []}
                inRouter={inRouter}
                onRename={handleRenameAccount}
                onSignInAgain={handleReauthSignIn}
                onConfirmIdentity={handleConfirmSignInIdentity}
                onRefreshSignIn={handleRefreshSignIn}
                reauthingId={reauthingSignInId}
                confirmingId={confirmingSignInId}
                refreshingId={refreshingSignInId}
                confirmErrors={confirmSignInErrors}
                refsError={activePool?.harnessSignInRefsError}
              />
            ) : (
              <p className="text-xs text-muted-foreground" data-machine-sign-ins-link>
                Computers&apos; own sign-ins are managed in{" "}
                {inRouter ? (
                  <Link
                    to="/admin/harnesses?tab=machines"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Admin › Harnesses › Machines
                  </Link>
                ) : (
                  <a
                    href="/admin/harnesses?tab=machines"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Admin › Harnesses › Machines
                  </a>
                )}
                .
              </p>
            )
          ) : null}
        </div>
      ) : (
        <PoolEditor
          embedded={embedded}
          flat={flat}
          poolsSupported={poolsSupported}
          pools={displayPools}
          activePool={activePool}
          activePoolHasRouter={activePoolHasRouter}
          orderedProviders={orderedProviders}
          accountRows={accountRows}
          accountFilter={accountFilter}
          onChangeFilter={setAccountFilter}
          movingAccount={movingAccount}
          savingPool={savingPool}
          onListMove={handleListMove}
          renderRowControls={(row) => rowParts.get(row.id)?.controls}
          renderRowFooter={(row) => rowParts.get(row.id)?.footer}
          onOpenRow={(row) => openAccountWindow(row.id)}
          availableToAdd={availableToAdd}
          onAddExistingToPool={handleAddExistingToPool}
          onConnectNewAccount={() => openModal()}
          boundKeys={activePoolBoundKeys}
          unpooledAccounts={unpooledAccounts}
          onAddUnpooledAccount={handleAddUnpooledAccount}
          onOpenAccount={(accountId) => openDetail(accountId)}
          onCreatePool={openCreatePoolModal}
          harnessSignInsSlot={
            !embedded ? (
              harnessSignIns.length > 0 || activePool?.harnessSignInRefsError ? (
                <HarnessSignInsSection
                  signIns={harnessSignIns}
                  quotaByKey={harnessQuotaByKey}
                  usageSnapshots={providerUsage?.providers ?? []}
                  inRouter={inRouter}
                  onRename={handleRenameAccount}
                  onSignInAgain={handleReauthSignIn}
                  onConfirmIdentity={handleConfirmSignInIdentity}
                  onRefreshSignIn={handleRefreshSignIn}
                  reauthingId={reauthingSignInId}
                  confirmingId={confirmingSignInId}
                  refreshingId={refreshingSignInId}
                  confirmErrors={confirmSignInErrors}
                  refsError={activePool?.harnessSignInRefsError}
                />
              ) : (
                <p className="text-xs text-muted-foreground" data-machine-sign-ins-link>
                  Computers&apos; own sign-ins are managed in{" "}
                  {inRouter ? (
                    <Link
                      to="/admin/harnesses?tab=machines"
                      className="underline underline-offset-2 hover:text-foreground"
                    >
                      Admin › Harnesses › Machines
                    </Link>
                  ) : (
                    <a
                      href="/admin/harnesses?tab=machines"
                      className="underline underline-offset-2 hover:text-foreground"
                    >
                      Admin › Harnesses › Machines
                    </a>
                  )}
                  .
                </p>
              )
            ) : null
          }
          allHarnessSignIns={harnessSignIns}
          harnessQuotaByKey={harnessQuotaByKey}
          usageSnapshots={providerUsage?.providers ?? []}
          reauthingSignInId={reauthingSignInId}
          confirmingSignInId={confirmingSignInId}
          refreshingSignInId={refreshingSignInId}
          confirmSignInErrors={confirmSignInErrors}
          onAddSignInToPool={handleAddSignInToPool}
          onRemoveSignInFromPool={handleRemoveSignInFromPool}
          onRenameSignIn={handleRenameAccount}
          onSignInAgain={handleReauthSignIn}
          onConfirmSignInIdentity={handleConfirmSignInIdentity}
          onRefreshSignIn={handleRefreshSignIn}
          onChangeAllowedHarnesses={handleChangeAllowedHarnesses}
          projects={projectCtx?.projects ?? []}
          projectsReadFailed={projectCtx?.projectsReadFailed}
          harnesses={harnessPoolUsages}
          harnessesWithoutPool={harnessesWithoutPool}
          harnessesLoading={harnessesPoolLoading}
          harnessesError={harnessesPoolError}
          onSelectProject={projectCtx?.setSelectedProjectId}
          profiles={routingProfiles ?? []}
          onSaveAdvancedPatch={handleSaveAdvancedPatch}
          onPrepareDeletePool={handlePrepareDeletePool}
          onDeletePool={handleDeletePoolAfterQueue}
          conflict={activeConflict}
          conflictCurrentPool={activeSavedPool}
          conflictFormatContext={conflictFormatContext}
          conflictBusy={savingPool || activePoolRedoing}
          conflictRedoDisabled={savingPool || activePoolBusy}
          onRedoConflict={handleRedoConflict}
          onDismissConflict={() => {
            if (activePool) clearPoolConflict(activePool.id);
          }}
          onRepairPool={handleRepairPool}
          onReloadPool={handleReloadPool}
          repairError={activeRepairError}
        />
      )}

      {/* Lightweight New pool dialog (name only — accounts & settings live on the new tab) */}
      <CreatePoolDialog
        open={createPoolOpen}
        defaultName={nextDefaultPoolName(displayPools)}
        busy={savingPool}
        onOpenChange={setCreatePoolOpen}
        onCreate={handleCreatePool}
      />

      {/* Embedded (the first-run and update gates) has no page header to carry
          the top-right "Add account" action, so it keeps its own button here;
          the real Settings page gets it from the title row instead. */}
      {embedded && !showFirstProviderCard && (
        <button
          onClick={() => openModal()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          Add account
        </button>
      )}

      {/* The Add an account dialog: every way in on this page opens this one. Closing it reads the accounts
          again: a sign-in that failed in it is on the card's record, and a last step closed early leaves its row
          offering it again. */}
      <AddAccountDialog
        open={addOpen}
        opensOn={addOpening}
        onClose={() => {
          setAddOpen(false);
          void loadProviders();
          if (poolsSupported) void reloadPools();
        }}
        onConnected={handleConnected}
        onAdded={announceAdded}
        nameOf={nameOfAccount}
        // D-1207 / T-1208: the new account joins the pool open here, even if its sign-in finishes after the dialog closes.
        onConnectStart={(providerId) => {
          if (!poolsSupported || !activePool) return;
          const pool = activePool;
          void setAccountAddTarget(gw, pool.id, storedProviderOfChoice(providerId, activeProviderDefs)).then((error) => {
            if (error) toast.error(`The new account may land in Default Pool, not ${pool.name}: ${error}`);
          });
        }}
      />

      {/* Migrate asks the data terms question before a key goes into use. */}
      {migrateAsk && (
        <MigrateConsentDialog
          key={migrateAsk.id}
          provider={migrateAsk.canonicalProvider ?? migrateAsk.provider}
          providerName={providerDisplayName(migrateAsk.canonicalProvider ?? migrateAsk.provider)}
          fromProcessEnv={migrateAsk.envSource === "process"}
          onCancel={() => setMigrateAsk(null)}
          onConfirm={() => {
            const target = migrateAsk;
            setMigrateAsk(null);
            handleMigrate(target);
          }}
        />
      )}
      {/* Removing an account while things depend on it: chats only ask once; anything else refuses with the list. */}
      <DisconnectReferencesDialog
        mode="account"
        name={dependentsAsk?.name ?? ""}
        left={dependentsAsk?.left ?? null}
        onCancel={() => setDependentsAsk(null)}
        onConfirm={(left) => {
          const target = dependentsAsk;
          setDependentsAsk(null);
          if (target && !left.refuses) {
            removeAccount(target.profileId, {
              acknowledgeDependents: left.fingerprint,
              ...(target.removeDerivedCount !== undefined ? { removeDerivedCount: target.removeDerivedCount } : {}),
              ...(target.confirmPoolIds && target.confirmPoolIds.length > 0 ? { confirmPoolIds: target.confirmPoolIds } : {}),
              ...(target.confirmConfigEntries && target.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: target.confirmConfigEntries }
                : {}),
            });
          }
        }}
      />
      {/* A disconnect that would leave things naming the provider asks once (chats only) or refuses, with the counts. */}
      <DisconnectReferencesDialog
        name={referencesAsk?.name ?? ""}
        left={referencesAsk?.left ?? null}
        onCancel={() => setReferencesAsk(null)}
        onConfirm={(left) => {
          const target = referencesAsk;
          setReferencesAsk(null);
          if (target && !left.refuses) {
            removeAccount(target.profileId, {
              acknowledgeReferences: left.fingerprint,
              ...(target.acknowledgeDependents ? { acknowledgeDependents: target.acknowledgeDependents } : {}),
              ...(target.removeDerivedCount !== undefined ? { removeDerivedCount: target.removeDerivedCount } : {}),
              ...(target.confirmPoolIds && target.confirmPoolIds.length > 0 ? { confirmPoolIds: target.confirmPoolIds } : {}),
              ...(target.confirmConfigEntries && target.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: target.confirmConfigEntries }
                : {}),
            });
          }
        }}
      />
      {/* Removing Player One AI's plan account asks once, in the runtime's words. */}
      <PlayerOnePlanRemoveDialog
        name={planAsk?.name ?? ""}
        ask={planAsk?.ask ?? null}
        onCancel={() => setPlanAsk(null)}
        onConfirm={() => {
          const target = planAsk;
          setPlanAsk(null);
          if (target) {
            removeAccount(target.profileId, {
              confirmPlayerOnePlanRemove: true,
              ...(target.acknowledgeDependents ? { acknowledgeDependents: target.acknowledgeDependents } : {}),
              ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
              ...(target.confirmPoolIds && target.confirmPoolIds.length > 0 ? { confirmPoolIds: target.confirmPoolIds } : {}),
              ...(target.confirmConfigEntries && target.confirmConfigEntries.length > 0
                ? { confirmConfigEntries: target.confirmConfigEntries }
                : {}),
            });
          }
        }}
      />
      {/* Disconnecting a provider that has 1p.json entries asks once, naming each entry before removing it. */}
      <DisconnectConfigEntriesDialog
        name={configEntriesAsk?.name ?? ""}
        ask={configEntriesAsk?.ask ?? null}
        onCancel={() => setConfigEntriesAsk(null)}
        onConfirm={(configEntries) => {
          const target = configEntriesAsk;
          setConfigEntriesAsk(null);
          if (target) {
            removeAccount(target.profileId, {
              confirmConfigEntries: configEntries,
              ...(target.acknowledgeDependents ? { acknowledgeDependents: target.acknowledgeDependents } : {}),
              ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
              ...(target.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
              ...(target.confirmPoolIds && target.confirmPoolIds.length > 0 ? { confirmPoolIds: target.confirmPoolIds } : {}),
              ...(target.removeDerivedCount !== undefined ? { removeDerivedCount: target.removeDerivedCount } : {}),
            });
          }
        }}
      />
      {/* Generic router connection disconnect confirm with synced account count. */}
      <AlertDialog
        open={disconnectAsk !== null}
        onOpenChange={(next) => {
          if (!next) setDisconnectAsk(null);
        }}
      >
        <AlertDialogContent data-router-disconnect-confirm>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Disconnect {disconnectAsk?.name} and remove{" "}
              {disconnectAsk?.syncedCount === 1
                ? "1 synced account"
                : `${disconnectAsk?.syncedCount ?? 0} synced accounts`}
              ?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Disconnecting this router connection removes its synced accounts from Arc. Nothing changes in the router
              itself.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = disconnectAsk;
                setDisconnectAsk(null);
                if (target) {
                  removeAccount(target.profileId, {
                    removeDerivedCount: target.syncedCount,
                    ...(target.acknowledgeDependents ? { acknowledgeDependents: target.acknowledgeDependents } : {}),
                    ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
                    ...(target.confirmPoolIds && target.confirmPoolIds.length > 0 ? { confirmPoolIds: target.confirmPoolIds } : {}),
                    ...(target.confirmConfigEntries && target.confirmConfigEntries.length > 0
                      ? { confirmConfigEntries: target.confirmConfigEntries }
                      : {}),
                  });
                }
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Unified account window -- opened by clicking any row, "Show" in the top line, or ?account=<id>. */}
      {detailModalProps && (
        <ProviderDetailModal
          open
          onOpenChange={(o) => {
            if (!o) {
              setDetailProviderId(null);
              setDetailFocusSection(undefined);
            }
          }}
          providerId={detailModalProps.p.provider}
          profileId={detailModalProps.p.id}
          viaLabel={detailModalProps.p.via?.label}
          title={detailModalProps.providerName}
          defaultName={accountName({ ...detailModalProps.p, customName: undefined })}
          account={detailModalProps.p.account ?? null}
          planTier={detailModalProps.planTier}
          planObservedAt={detailModalProps.planObservedAt}
          customName={detailModalProps.p.customName}
          catalogueAccount={detailModalProps.p.catalogueAccount}
          catalogueLinks={detailModalProps.p.catalogueLinks}
          accountKind={detailModalProps.p.accountKind}
          uses={usedFor[detailModalProps.p.id]?.rows}
          onlyHarness={usedFor[detailModalProps.p.id]?.onlyHarness}
          usedFor={detailModalProps.usedForProp}
          focusSection={detailFocusSection}
          statusBadge={detailModalProps.statusBadge}
          actions={detailModalProps.actions}
          accountUses={detailModalProps.p.uses}
          onSetAccountUse={
            detailModalProps.p.uses
              ? (kind, allowed) => void handleSetAccountUse(detailModalProps.p, kind, allowed)
              : undefined
          }
          settingAccountUseKind={
            settingAccountUse?.id === detailModalProps.p.id ? settingAccountUse.kind : null
          }
          machineOnlyLine={detailModalProps.machineOnlyLine}
          machineOverlapLine={detailModalProps.machineOverlapLine}
          routerCopy={detailModalProps.routerCopy}
          training={detailModalProps.p.training}
          agentUse={detailModalProps.p.agentUse}
          onSetAgentUse={(allowed) => void handleSetAgentUse(detailModalProps.p, allowed)}
          settingAgentUse={settingAgentUse === detailModalProps.p.id}
          ownerBilling={
            detailModalProps.p.source === "profile" && !detailModalProps.p.via
              ? detailModalProps.p.ownerBilling
              : undefined
          }
          providerModels={modelsByProvider[detailModalProps.p.provider]}
          onSetOwnerBilling={
            detailModalProps.p.source === "profile" && !detailModalProps.p.via
              ? (mode) => void handleSetOwnerBilling(detailModalProps.p, mode)
              : undefined
          }
          onSetModelOwnerBilling={
            detailModalProps.p.source === "profile" && !detailModalProps.p.via
              ? (modelId, mode) => void handleSetModelOwnerBilling(detailModalProps.p, modelId, mode)
              : undefined
          }
          onClearModelOwnerBilling={
            detailModalProps.p.source === "profile" && !detailModalProps.p.via
              ? () => void handleClearModelOwnerBilling(detailModalProps.p)
              : undefined
          }
          settingOwnerBilling={settingOwnerBilling === detailModalProps.p.id}
          settingOwnerBillingModel={settingOwnerBillingModel}
          onPlan={detailModalProps.p.source === "profile" ? savedPlanOf(detailModalProps.p) : undefined}
          planUnanswered={planUnanswered(detailModalProps.p, usedFor[detailModalProps.p.id])}
          showRouterPanelControls={
            !detailModalProps.p.via &&
            (detailModalProps.p.routerType === "cliproxy" ||
              isCliProxyRouterProviderId(detailModalProps.p.canonicalProvider ?? detailModalProps.p.provider))
          }
          onChangeRouterKey={
            !detailModalProps.p.via && detailModalProps.p.source === "profile"
              ? () => openRotateKey(detailModalProps.p)
              : undefined
          }
          onRouterKeyRotated={() => void loadProviders()}
          routerType={detailModalProps.p.via ? undefined : detailModalProps.p.routerType}
          address={
            !detailModalProps.p.via && (detailModalProps.p.needsAddress || detailModalProps.p.baseUrl)
              ? {
                  value: detailModalProps.p.baseUrl,
                  ...(detailModalProps.p.source === "profile" ? { onChange: () => openAddress(detailModalProps.p) } : {}),
                }
              : undefined
          }
          onRename={
            detailModalProps.p.source === "profile"
              ? (name) => handleRenameAccount(detailModalProps.p.id, name)
              : undefined
          }
          credential={
            detailModalProps.p.via
              ? undefined
              : {
                  authType: detailModalProps.p.keyless ? "No key (a keyless endpoint)" : credTypeBadge(detailModalProps.p),
                  keyPreview: detailModalProps.p.preview,
                  source:
                    detailModalProps.p.source === "env"
                      ? "Environment / config"
                      : detailModalProps.p.source === "profile"
                        ? "Saved profile"
                        : undefined,
                }
          }
        />
      )}

      {/* Rendered after ProviderDetailModal so pool removal and disconnect confirmations always stack above it. */}
      <PoolMembershipDialog
        ask={membershipAsk}
        busy={membershipBusy}
        note={membershipNote}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeMembership();
        }}
        onRemove={(alsoFrom) => void handleMembershipRemove(alsoFrom)}
        onDisconnect={(alsoFrom) => void handleMembershipDisconnect(alsoFrom)}
      />
    </div>
  );
}
