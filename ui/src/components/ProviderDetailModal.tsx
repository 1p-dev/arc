import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { Dialog, DialogClose, DialogContent, DialogDescription } from "@/components/ui/dialog";
import { ProviderLogo } from "@/components/ProviderLogo";
import {
  accountPlan,
  accountServiceLogoId,
  formatPoolPlanLabel,
  planWithoutCreditBalance,
  stripInternalViaIds,
} from "@/lib/accountPoolDisplay";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { AccountTestControl } from "@/components/account-test/AccountTestControl";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import type { AccountKind } from "@/lib/accountKind";
import type { ProviderAccount } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import type { ProviderAccountNotes } from "@/lib/providerConnectCards";
import { planAnswerValue, planWordsFor } from "@/lib/planQuestion";
import { getCachedProviderAccounts } from "@/gateway/providerAccounts";
import { PROVIDER_PANEL_LINKS, safeExternalUrl, type ProviderPageLinks } from "@/lib/provider-links";
import { cn } from "@/lib/utils";
import {
  isPlayerOnePlanProvider,
  isPlayerOneTrialProvider,
  PLAYER_ONE_TRIAL_DISPLAY_NAME,
} from "@/components/add-account/playerOnePlans";
import {
  addressFact,
  buildAccountFacts,
  buildCredentialFacts,
  fmtDateTime,
  planBadge,
  type AccountFacts,
  type AddressFact,
  type Fact,
} from "@/components/provider-detail/account-facts";
import { AccountActionBar, type AccountDetailActions } from "@/components/provider-detail/AccountActionBar";
import { AccountCapabilitiesSection } from "@/components/provider-detail/AccountCapabilitiesSection";
import { AccountTrainingSection } from "@/components/provider-detail/AccountTrainingSection";
import { AccountUsageSection, WithAccountUsage, type UsageRefresh } from "@/components/provider-detail/AccountUsage";
import { LimitResetNotice } from "@/components/limit-resets/LimitResetNotice";
import { LimitResetsSection } from "@/components/limit-resets/LimitResetsSection";
import { serviceAndPlan } from "@/components/limit-resets/limit-reset-words";
import { BillingSection } from "@/components/provider-detail/BillingSection";
import { CapabilitiesSection } from "@/components/provider-detail/CapabilitiesSection";
import { billingLines } from "@/components/provider-detail/billing-lines";
import { ConnectionTitle } from "@/components/provider-detail/ConnectionTitle";
import { DETAIL_CARD, DetailSection, FactSection } from "@/components/provider-detail/DetailSection";
import { UseInArcSection, type RouterCopyControlsProps } from "@/components/provider-detail/UseInArcSection";
import { UsedForSection, type UsedForSectionProps } from "@/components/provider-detail/UsedForSection";
import { AccountAgentUse } from "@/components/settings/agent-use/AccountAgentUse";
import { AccountOwnerBilling } from "@/components/settings/owner-billing/AccountOwnerBilling";
import type { OwnerBillingModelItem } from "@/components/settings/owner-billing/ModelBillingOverrides";
import {
  isAccountNotUsedInArc,
  shortWarningText,
  type AccountTrainingInfo,
  type AccountUsesView,
  type AccountUseSwitch,
} from "@/lib/accountUse";
import type { AgentUseView } from "@/lib/agentUse";
import { billingCanCost } from "@/lib/billingPhrase";
import type { OwnerBillingMode, OwnerBillingView } from "@/lib/ownerBilling";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { ProviderAbout } from "@/components/provider-detail/ProviderAbout";
import { RouterPanelSection } from "@/components/provider-detail/RouterPanelSection";
import { managementHeldSentence } from "@/lib/routerManagementHold";
import { isCliProxyRouterProviderId } from "@/gateway/routerPanelApi";

const PLAYER_ONE_TRAINING_FALLBACK: AccountTrainingInfo = {
  trains: "unknown",
  note: "Player One doesn't train on your chats. The trial's AI company isn't named, so whether it does is not known.",
  link: "https://1p.dev/terms/ai-trial/#section-4",
  linkLabel: "AI Trial Terms",
};

/**
 * A provider's official status page, from its model catalogue file (the
 * `status` link). The caller passes the links it already holds (an
 * `onboard.status` row's `catalogueLinks`); without them it reads the shared
 * provider-accounts cache, which holds every connected provider's links, so the
 * header, the status bar and the usage menu ask the same one source. Undefined
 * when the provider publishes none (Ollama Cloud, Z.AI): the link is hidden
 * rather than pointing at a guess.
 */
export function providerStatusUrl(providerId: string, links?: ProviderPageLinks): string | undefined {
  const known = links ?? getCachedProviderAccounts()?.catalogueLinks?.[providerId.trim().toLowerCase()];
  return safeExternalUrl(known?.status);
}

/**
 * The two-column body and the dialog's width. The columns are decided by the
 * room the dialog has, through a size container, not by the viewport
 * (ui-responsive): under 44rem of it the two columns stack, use controls first
 * and usage/billing/facts under them. What the provider publishes about itself
 * is one row across both, under them, with the sync time last. The dialog takes
 * 54rem when it has both columns to fill and 34rem when it has only facts, so a
 * key with nothing to meter is not a wide empty frame.
 */
const DIALOG_FRAME =
  "flex max-h-[min(52rem,calc(100dvh-6rem))] max-w-none flex-col gap-0 overflow-hidden rounded-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-[20px]";
const DIALOG_WIDE = "w-[min(54rem,calc(100vw-2rem))]";
const DIALOG_NARROW = "w-[min(34rem,calc(100vw-2rem))]";
const BODY = "overflow-y-auto [container-name:provider-detail] [container-type:inline-size]";
const COLUMNS =
  "grid grid-cols-1 gap-x-6 gap-y-6 px-5 pb-6 pt-2 sm:px-6 [@container_provider-detail_(min-width:44rem)]:grid-cols-2";
const COLUMN = "min-w-0 space-y-6";

/** The dialog's close: the band's 32px round button, reaching 44px on a touch screen. */
function CloseButton() {
  return (
    <DialogClose asChild>
      <button type="button" aria-label="Close" className={cn(PANEL_BAND_BUTTON, "relative -mr-1.5 mt-1")}>
        <X aria-hidden="true" className="h-4 w-4" />
        <ShellTouchReach />
      </button>
    </DialogClose>
  );
}

/** The window's facts: a sign-in's account facts, else the credential's, each with a router's Address when given.
 *  A synced virtual account (`viaLabel` present) shows only a read-only "Through <router>" fact, never the router's
 *  address or shared client key. */
function accountWindowFacts(
  account: ProviderAccount | null | undefined,
  credential: { authType?: string; keyPreview?: string; source?: string } | undefined,
  address: AddressFact | undefined,
  viaLabel: string | undefined,
  managementHeldUntil?: number,
  credits?: string,
): AccountFacts {
  if (viaLabel) {
    const built = account ? buildAccountFacts(account, credits) : { billing: [], groups: [] };
    return {
      ...built,
      groups: [
        ...built.groups,
        {
          title: "Connection",
          description: "How Arc reaches this account.",
          facts: [
            { label: "Through", value: viaLabel },
            ...(managementHeldUntil !== undefined
              ? [{ label: "Management key", value: managementHeldSentence(managementHeldUntil, Date.now()) }]
              : []),
          ],
        },
      ],
    };
  }
  if (!account) return { billing: [], groups: buildCredentialFacts(credential, address) };
  const built = buildAccountFacts(account, credits);
  if (!address) return built;
  return {
    ...built,
    groups: [...built.groups, { title: "Connection", description: "Where Arc sends its requests.", facts: [addressFact(address)] }],
  };
}

/** The window's line for Player One Trial's billing, in place of a key's "An API key serves it…" (T-1207). */
const MANAGED_BILLING_MEANING = "Player One bills its use, under your Player One plan.";

/** Player One Trial's facts: what the account reports, then that Player One manages the connection (T-1207). */
function withManagedConnection(facts: AccountFacts): AccountFacts {
  return {
    ...facts,
    groups: [
      ...facts.groups,
      {
        title: "Connection",
        description: "Player One manages this connection. There is nothing to set up or sign in to.",
        facts: [{ label: "Managed by", value: "Player One" }],
      },
    ],
  };
}

/**
 * Everything Player One knows about one provider account. The connection's
 * name is the title, renamed in place where the page allows it, with the
 * provider, the account's kind and plan and who is signed in beneath it. The
 * body is two columns on a desktop and one on a phone: on the left what the
 * account does (Use in Arc, Used automatically for, access and training
 * controls), on the right its usage meters (when present), how it bills, and
 * what it is (the account, its organisation, its credential and identifiers),
 * with what the provider publishes about itself across the bottom. Every
 * section is a heading over one surface card (ui-surfaces), and a section with
 * nothing to say is left out.
 *
 * Callers: the Accounts page (a row's details, with the rename and the
 * account's Used for answer) and the header's usage chips (read only). With a
 * `profileId` the header carries the account's Test, the same call as the
 * row's (`providers.testAccount`).
 */
export function ProviderDetailModal({
  open,
  onOpenChange,
  providerId,
  profileId,
  title,
  defaultName,
  account,
  planTier,
  planObservedAt,
  credential,
  customName,
  onRename,
  catalogueAccount,
  catalogueLinks,
  onPlan,
  planUnanswered,
  accountKind,
  uses,
  onlyHarness,
  accountUses,
  onSetAccountUse,
  settingAccountUseKind,
  machineOnlyLine,
  machineOverlapLine,
  routerCopy,
  training,
  agentUse,
  onSetAgentUse,
  settingAgentUse,
  ownerBilling,
  providerModels,
  onSetOwnerBilling,
  onSetModelOwnerBilling,
  onClearModelOwnerBilling,
  settingOwnerBilling,
  settingOwnerBillingModel,
  showRouterPanelControls,
  onChangeRouterKey,
  onRouterKeyRotated,
  routerType,
  address,
  statusBadge,
  viaLabel,
  routerManagementHeldUntil,
  actions,
  usedFor,
  focusSection,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Runtime provider id, used for the brand logo (e.g. "anthropic"). */
  providerId: string;
  /** Auth-profile id (`provider:label`). Optional: pass it to show this
   *  account's live usage. Without it the modal subscribes to no usage. */
  profileId?: string;
  /** The provider's name, e.g. "Claude" or "Google Gemini". */
  title: string;
  /** What the page calls this connection when it has no name of its own (the Providers row's "OpenAI API key"); defaults to `title`. */
  defaultName?: string;
  /** OAuth account, when the provider has one. */
  account?: ProviderAccount | null;
  /** Plan tier chip override; else derived from the account's planLabel. */
  planTier?: string;
  /** When the displayed plan label was last read from the provider or session (epoch ms). */
  planObservedAt?: number;
  /** Credential summary for key/env/config providers (no OAuth account). */
  credential?: { authType?: string; keyPreview?: string; source?: string };
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  /** Present on the Accounts page, where the connection can be renamed. */
  onRename?: (name: string) => Promise<void>;
  /** The catalogue's terms and billing notes for this provider. */
  catalogueAccount?: ProviderAccountNotes;
  /** The catalogue's links to this provider's own pages; without them the
   *  panel reads the shared provider-accounts cache for the status page. */
  catalogueLinks?: ProviderPageLinks;
  /** Whether the operator marked this account as on a plan, for when `usedFor` brings no answer; left out where the
   *  account is not a saved connection, or nobody is known to have said so. */
  onPlan?: boolean;
  /** The operator has still to say whether it is on a plan, so nothing here says how it bills. */
  planUnanswered?: boolean;
  /** This account's kind ("API", "Subscription" or "Included"), shown under the title. */
  accountKind?: AccountKind;
  /** The account's Used for answer (`providers.usedFor`): how each use bills, drawn as the billing chips. */
  uses?: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase">>;
  /** The one harness the account serves, when its Used for answer names one (a sign-in held on a computer). */
  onlyHarness?: string;
  /** Unified account-use switches (`uses: { arc, agents, unattended, others }`) from `onboard.status`. */
  accountUses?: AccountUsesView;
  onSetAccountUse?: (kind: AccountUseSwitch, allowed: boolean) => void;
  settingAccountUseKind?: AccountUseSwitch | null;
  /** Read-only Use in Arc line for machine sign-ins (e.g. "Used only by Antigravity on <computer>"). */
  machineOnlyLine?: string;
  /** Extra risk sentence when the same email is also signed in on a paired computer (absorbs #1009, provider-free). */
  machineOverlapLine?: string;
  /** Router-copy note and "Pause in the router too" controls. */
  routerCopy?: RouterCopyControlsProps;
  /** Vendor data-training policy from the catalogue (`onboard.status` `training`). */
  training?: AccountTrainingInfo;
  /** Its "Let my agents use it" switch, on an account a coding harness can use; with `onSetAgentUse` it can change. */
  agentUse?: AgentUseView;
  onSetAgentUse?: (allowed: boolean) => void;
  settingAgentUse?: boolean;
  /** Operator-only billing setting on a router or custom connection (A-1129-01). */
  ownerBilling?: OwnerBillingView;
  providerModels?: readonly OwnerBillingModelItem[];
  onSetOwnerBilling?: (mode: OwnerBillingMode | null) => void;
  onSetModelOwnerBilling?: (modelId: string, mode: OwnerBillingMode | null) => void;
  onClearModelOwnerBilling?: () => void;
  settingOwnerBilling?: boolean;
  settingOwnerBillingModel?: string | null;
  /** True on Admin -> Accounts so CLIProxyAPI routers expose their operator-only management panel controls. */
  showRouterPanelControls?: boolean;
  /** Opens the same-address CLIProxyAPI client-key rotation form (T-1212 PR 2). */
  onChangeRouterKey?: () => void;
  /** Called after one-click minted client-key rotation succeeds so parent state refreshes (T-1212 PR 2). */
  onRouterKeyRotated?: () => void;
  /** The account is a CLIProxyAPI router's under another id (a named instance, `cliproxy-2`), by its stored type. */
  routerType?: "cliproxy";
  /** A router's address (CLIProxyAPI), shown as the Address fact; `onChange` adds its Change (Accounts only). */
  address?: AddressFact;
  /** Active abnormal status pill (Cooling, Off until ..., Signed out, Needs address, issue) shown in the subtitle. */
  statusBadge?: ReactNode;
  /** Transport label for a synced virtual account (e.g. "CLIProxyAPI"): shows "Through CLIProxyAPI" and hides router-connection-only controls. */
  viaLabel?: string;
  /** The account's router refused its management key until then (epoch ms): said beside "Through"; chat is unaffected. */
  routerManagementHeldUntil?: number;
  /** Unified header action strip (Clear cooldown, Turn back on, Sign in again, Migrate, Test, Refresh, Turn off, Remove / Managed in). */
  actions?: AccountDetailActions;
  /** Interactive Used for section inside the modal; replaces the read-only CapabilitiesSection when present. */
  usedFor?: UsedForSectionProps;
  /** Scrolls the named section into view when the modal opens (e.g. from "Show" or `?account=`). */
  focusSection?: "used-for";
}) {
  const [editingName, setEditingName] = useState(false);
  /** The account whose saved plan answer is open to be corrected, so a window moved to another account shows its own. */
  const [changingPlanOf, setChangingPlanOf] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const resolvedCustomName = customName ?? account?.customName;
  const resolvedViaLabel = viaLabel?.trim() || account?.via?.label?.trim() || undefined;
  const isVia = Boolean(resolvedViaLabel);
  const extensionRetired = actions?.extensionRetired === true;
  const extensionNotInstalled = actions?.extensionNotInstalled === true || extensionRetired;
  // Player One Trial is managed centrally (T-1207): the window shows no key, address, plan switch or API chip,
  // titled "Player One AI", only that Player One manages it. Player One Provider keeps its normal window.
  const managedByPlayerOne = isPlayerOneTrialProvider(providerId);
  const effectiveTitle = managedByPlayerOne ? PLAYER_ONE_TRIAL_DISPLAY_NAME : title;
  const effectiveDefaultName = managedByPlayerOne ? PLAYER_ONE_TRIAL_DISPLAY_NAME : defaultName;
  const effectiveAccountKind = managedByPlayerOne && accountKind === "api" ? undefined : accountKind;
  const effectiveCredential = isVia || managedByPlayerOne ? undefined : credential;
  const effectiveAddress = isVia || managedByPlayerOne ? undefined : address;
  const effectiveOwnerBilling = extensionRetired || isVia ? undefined : ownerBilling;
  const effectiveUsedFor = extensionRetired
    ? undefined
    : usedFor
      ? extensionNotInstalled
        ? { ...usedFor, onSwitch: undefined, onConfirmPlan: undefined }
        : usedFor
      : undefined;
  const effectiveOnSetAgentUse = extensionNotInstalled
    ? undefined
    : accountUses?.agents && onSetAccountUse
      ? (allowed: boolean) => onSetAccountUse("agents", allowed)
      : onSetAgentUse ?? (onSetAccountUse ? (allowed: boolean) => onSetAccountUse("agents", allowed) : undefined);
  const effectiveOnSetAccountUse = extensionNotInstalled ? undefined : onSetAccountUse;
  const effectiveAgentUse = extensionRetired ? undefined : (accountUses?.agents ?? agentUse);
  const agentShortWarning = shortWarningText(
    accountUses?.agents?.warning ??
      (accountUses?.arc?.default === "on" ? accountUses.arc.warning : undefined),
  );
  const notUsedInArc = isAccountNotUsedInArc(accountUses);
  const isRouterConnection = !isVia && (isCliProxyRouterProviderId(providerId) || routerType === "cliproxy");
  const routerConnectionLine =
    isRouterConnection && !accountUses?.arc
      ? "This is the router connection. Each account it brings in has its own Use in Arc switch."
      : undefined;
  const hasUseInArcSection =
    !extensionRetired && Boolean((profileId && (accountUses?.arc || machineOnlyLine)) || routerConnectionLine);
  const fallbackDataPageUrl =
    safeExternalUrl(accountKind === "subscription" ? catalogueLinks?.subscriptionDataUse ?? catalogueLinks?.dataUse : catalogueLinks?.dataUse);
  const effectiveTraining =
    training ?? (isPlayerOnePlanProvider(providerId) ? PLAYER_ONE_TRAINING_FALLBACK : undefined);
  const hasTrainingSection =
    !extensionRetired && !isRouterConnection && Boolean(effectiveTraining || fallbackDataPageUrl || profileId);
  const effectiveOnSetOwnerBilling = extensionNotInstalled ? undefined : onSetOwnerBilling;
  const effectiveOnSetModelOwnerBilling = extensionNotInstalled ? undefined : onSetModelOwnerBilling;
  const effectiveOnClearModelOwnerBilling = extensionNotInstalled ? undefined : onClearModelOwnerBilling;
  const facts = managedByPlayerOne
    ? withManagedConnection(accountWindowFacts(account, undefined, undefined, resolvedViaLabel))
    : accountWindowFacts(account, effectiveCredential, effectiveAddress, resolvedViaLabel, routerManagementHeldUntil);
  const effectiveUses = extensionRetired ? undefined : (uses ?? effectiveUsedFor?.answer.rows);
  const lines = billingLines(effectiveUses);
  const syncedAt = account
    ? Math.max(account.fetchedAt || 0, planObservedAt || 0) || undefined
    : undefined;
  const synced = syncedAt ? fmtDateTime(syncedAt) : undefined;
  const statusUrl = providerStatusUrl(providerId, catalogueLinks);
  const pageLinks = PROVIDER_PANEL_LINKS.flatMap(({ key, label }) => {
    const href = safeExternalUrl(catalogueLinks?.[key]);
    return href ? [{ key, label, href }] : [];
  });
  const displayName = stripInternalViaIds(resolvedCustomName ?? effectiveDefaultName) ?? effectiveTitle;
  const asksPlan = planUnanswered === true || effectiveUsedFor?.answer.planQuestion !== undefined;
  const planAnswer = managedByPlayerOne ? undefined : effectiveUsedFor?.answer.planAnswer;
  const changingPlan = planAnswer !== undefined && changingPlanOf !== null && changingPlanOf === profileId;
  // The uses are where the answer is corrected, so there is no Change where they aren't shown or can't be saved.
  const canChangePlan = Boolean(planAnswer && effectiveUsedFor?.onConfirmPlan && effectiveUsedFor.answer.rows.length > 0 && !notUsedInArc);
  const planWords = planWordsFor(planAnswer?.words ?? catalogueAccount?.planWords, effectiveTitle);
  const planFact: Fact | undefined = planAnswer
    ? {
        label: planWords.fact,
        value: planAnswerValue(planAnswer),
        ...(canChangePlan && !changingPlan
          ? {
              action: {
                label: "Change",
                ariaLabel: `Change “${planWords.fact}” for ${displayName}`,
                onClick: () => setChangingPlanOf(profileId ?? null),
              },
            }
          : {}),
      }
    : !extensionRetired && !managedByPlayerOne && accountKind !== "included" && catalogueAccount?.accountPlan && onPlan !== undefined
      ? { label: planWords.fact, value: onPlan ? "Yes" : "No" }
      : undefined;
  const planMeaning = planAnswer?.onPlan ? planAnswer.words?.on : undefined;
  // How it bills follows from the answer, so nothing here says so while the question is open.
  const hasBilling =
    !extensionRetired &&
    !asksPlan &&
    (managedByPlayerOne ||
      lines.length > 0 ||
      Boolean(catalogueAccount?.billingNote) ||
      planFact !== undefined ||
      facts.billing.length > 0);
  const hasInteractiveUsedFor = Boolean(
    effectiveUsedFor && (effectiveUsedFor.answer.rows.length > 0 || Boolean(effectiveUsedFor.machineContent)),
  );

  useEffect(() => {
    if (!open || focusSection !== "used-for") return;
    const frame = requestAnimationFrame(() => {
      const target = bodyRef.current?.querySelector("[data-provider-detail-used-for]");
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open, focusSection, profileId, hasInteractiveUsedFor]);

  // Who is signed in, or which key: the provider's name leads only when the title is the operator's own name.
  // The title is the operator's name, else the email, else the provider (`accountDisplayName`), so the line under it
  // never repeats the title: the email follows a name, the provider follows an email, and a key's preview follows the provider.
  const titleIsName = Boolean(resolvedCustomName);
  const titleIsEmail = !titleIsName && Boolean(account?.email);
  const identity = titleIsName
    ? (account?.email ?? (effectiveCredential?.keyPreview || undefined))
    : titleIsEmail
      ? undefined
      : effectiveCredential?.keyPreview || undefined;
  const hasAbout = !extensionRetired && (Boolean(statusUrl) || pageLinks.length > 0 || Boolean(catalogueAccount?.termsNote));
  const nothingToSay = facts.groups.length === 0 && !hasAbout;
  const subtitle = [
    titleIsName || titleIsEmail ? effectiveTitle : undefined,
    identity,
    resolvedViaLabel ? `Through ${resolvedViaLabel}` : undefined,
  ].filter((part): part is string => Boolean(part));

  const body = (usage: ProviderUsageSnapshot | undefined, refresh?: UsageRefresh): ReactNode => {
    const readPlan =
      usage && !usage.stale && !usage.error ? formatPoolPlanLabel({ provider: providerId }, usage.plan) : undefined;
    const freshUsagePlan = readPlan?.toLowerCase() === effectiveTitle.toLowerCase() ? undefined : readPlan;
    // The badge keeps the form it was opened with: the full name ("ChatGPT Pro") or the tier alone ("Pro").
    const serviceWord = /^(claude|chatgpt)\s+/i;
    const usagePlan = serviceWord.test(planTier ?? "")
      ? freshUsagePlan
      : freshUsagePlan?.replace(serviceWord, "").trim() || freshUsagePlan;
    const usageObservedAt = usage && !usage.stale && !usage.error ? (usage.planObservedAt ?? 0) : 0;
    const baselineObservedAt = Math.max(account?.fetchedAt ?? 0, planObservedAt ?? 0);
    const preferLiveUsagePlan = Boolean(usagePlan) && (!planTier || usageObservedAt > baselineObservedAt);
    const resolvedPlanTier = preferLiveUsagePlan ? usagePlan : (planTier ?? usagePlan);
    const effectiveAccountForFacts =
      account && preferLiveUsagePlan && freshUsagePlan
        ? { ...account, planLabel: freshUsagePlan, fetchedAt: Math.max(account.fetchedAt || 0, usageObservedAt) }
        : account;
    // The credit balance ChatGPT sends with the plan is the account's: a row of its own, from the newer of the two.
    const credits =
      account &&
      accountPlan(
        { provider: providerId, account },
        usage && !usage.stale && !usage.error
          ? { usagePlan: usage.plan, usagePlanObservedAt: usage.planObservedAt }
          : {},
      ).creditBalance;
    const liveFacts =
      effectiveAccountForFacts === account && !credits
        ? facts
        : managedByPlayerOne
          ? withManagedConnection(accountWindowFacts(effectiveAccountForFacts, undefined, undefined, resolvedViaLabel))
          : accountWindowFacts(effectiveAccountForFacts, effectiveCredential, effectiveAddress, resolvedViaLabel, routerManagementHeldUntil, credits);
    const liveSynced =
      effectiveAccountForFacts && usageObservedAt > (syncedAt ?? 0)
        ? fmtDateTime(usageObservedAt)
        : synced;
    const livePlanLastRead = !effectiveAccountForFacts
      ? fmtDateTime(planObservedAt ?? usage?.planObservedAt)
      : undefined;
    // A router account's stored plan can hold a credit balance too.
    const badge = planWithoutCreditBalance(
      { provider: providerId },
      planBadge(effectiveAccountForFacts, resolvedPlanTier),
    );
    const hasLeftColumn =
      !extensionRetired &&
      (hasUseInArcSection ||
        hasInteractiveUsedFor ||
        Boolean(effectiveAgentUse && profileId) ||
        Boolean((accountUses?.unattended || accountUses?.others) && profileId && !notUsedInArc) ||
        hasTrainingSection ||
        Boolean(effectiveOwnerBilling && profileId) ||
        (!hasInteractiveUsedFor && hasBilling));
    const twoColumns = hasLeftColumn;
    const usageNode = extensionRetired ? null : notUsedInArc ? (
      <DetailSection title="Usage" description={null}>
        <div className={cn(DETAIL_CARD, "px-4 py-3")} data-usage-not-used-in-arc>
          <p className="text-xs text-muted-foreground">Usage not read: not used in Arc</p>
        </div>
      </DetailSection>
    ) : usage ? (
      <AccountUsageSection snapshot={usage} refresh={refresh} />
    ) : null;
    const noDetails = nothingToSay && !twoColumns && !hasBilling && !usageNode;
    const routerPanelEligible =
      Boolean(showRouterPanelControls) && !isVia && (isCliProxyRouterProviderId(providerId) || routerType === "cliproxy");
    const billingNode = hasBilling ? (
      <BillingSection
        lines={lines}
        note={managedByPlayerOne ? MANAGED_BILLING_MEANING : catalogueAccount?.billingNote}
        meaning={managedByPlayerOne ? MANAGED_BILLING_MEANING : planMeaning}
        planFact={planFact}
        facts={liveFacts.billing}
      />
    ) : null;
    const factsColumn =
      Boolean(usageNode) ||
      liveFacts.groups.length > 0 ||
      (hasInteractiveUsedFor && hasBilling) ||
      noDetails ||
      routerPanelEligible ? (
        <div className={COLUMN} data-provider-detail-column="facts">
          {usageNode}
          {profileId && !extensionRetired && !notUsedInArc ? (
            <LimitResetsSection
              profileId={profileId}
              providerName={effectiveTitle}
              accountName={displayName}
              plan={badge ? serviceAndPlan(effectiveTitle, badge) : undefined}
              behindRouter={isVia}
            />
          ) : null}
          {hasInteractiveUsedFor ? billingNode : null}
          {liveFacts.groups.map((group) => (
            <FactSection key={group.title} title={group.title} description={group.description} facts={group.facts} />
          ))}
          {routerPanelEligible ? (
            <RouterPanelSection
              instanceId={providerId}
              onChangeClientKey={onChangeRouterKey ?? address?.onChange}
              onClientKeyRotated={onRouterKeyRotated}
            />
          ) : null}
          {noDetails && !routerPanelEligible ? (
            <p className="text-sm text-muted-foreground">No more details available.</p>
          ) : null}
        </div>
      ) : null;
    const aboutRow =
      hasAbout || liveSynced || livePlanLastRead ? (
        <div className={cn(COLUMN, "col-span-full")} data-provider-detail-row="about">
          <ProviderAbout
            providerName={effectiveTitle}
            termsNote={catalogueAccount?.termsNote}
            statusUrl={statusUrl}
            links={pageLinks}
          />
          {liveSynced ? <p className="text-xs text-muted-foreground">Account details last synced {liveSynced}</p> : null}
          {livePlanLastRead ? (
            <p className="text-xs text-muted-foreground" data-plan-last-read>
              Plan last read {livePlanLastRead}
            </p>
          ) : null}
        </div>
      ) : null;
    return (
      <DialogContent
        showCloseButton={false}
        className={cn(DIALOG_FRAME, twoColumns ? DIALOG_WIDE : DIALOG_NARROW)}
        onEscapeKeyDown={(event) => {
          // Escape in the rename field leaves the field, not the dialog.
          if (editingName) {
            event.preventDefault();
            setEditingName(false);
          }
        }}
        data-provider-detail
      >
        <div className="group/header flex shrink-0 items-start gap-3.5 px-5 pb-3 pt-5 sm:px-6">
          <ProviderLogo
            providerId={accountServiceLogoId({ provider: providerId })}
            name={effectiveTitle}
            className="mt-0.5 h-11 w-11 rounded-xl"
          />
          <div className="min-w-0 flex-1">
            <ConnectionTitle
              name={displayName}
              customName={resolvedCustomName}
              defaultName={stripInternalViaIds(effectiveDefaultName) ?? effectiveTitle}
              onRename={onRename}
              editing={editingName}
              onEditingChange={setEditingName}
            />
            <DialogDescription className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
              {subtitle.map((part, index) => (
                <span key={index} className="flex min-w-0 items-center gap-2">
                  {index > 0 ? <span aria-hidden="true">·</span> : null}
                  <span className="min-w-0 truncate">{part}</span>
                </span>
              ))}
              <AccountKindLabel kind={asksPlan ? undefined : effectiveAccountKind} />
              <PlanTag plan={badge} />
              {statusBadge}
              {subtitle.length === 0 && !effectiveAccountKind && !badge && !statusBadge ? (
                <span>{effectiveCredential?.authType ?? "Provider details"}</span>
              ) : null}
            </DialogDescription>
            {profileId && !actions ? (
              /* Fallback test control when rendered without the unified action bar (e.g. bare unit tests). */
              <AccountTestControl
                provider={providerId}
                account={profileId}
                label={`Test ${displayName}`}
                className="-ml-2.5 mt-1.5 flex min-w-0 items-start gap-1"
              />
            ) : null}
          </div>
          <CloseButton />
        </div>

        {actions ? <AccountActionBar actions={actions} /> : null}
        {profileId && !extensionRetired && !notUsedInArc ? <LimitResetNotice profileId={profileId} providerName={effectiveTitle} /> : null}

        <QuietScroller ref={bodyRef} frameClassName="flex-auto" className={BODY}>
          <div className={cn(COLUMNS, actions && "pt-4")}>
            {twoColumns ? (
              <div className={COLUMN} data-provider-detail-column="use">
                {hasUseInArcSection ? (
                  <UseInArcSection
                    profileId={profileId ?? providerId}
                    accountName={displayName}
                    arcUse={accountUses?.arc}
                    machineOnlyLine={machineOnlyLine}
                    routerConnectionLine={routerConnectionLine}
                    overlapLine={machineOverlapLine}
                    busy={settingAccountUseKind === "arc"}
                    disabled={extensionNotInstalled}
                    onChange={effectiveOnSetAccountUse ? (allowed) => effectiveOnSetAccountUse("arc", allowed) : undefined}
                    routerCopy={routerCopy}
                  />
                ) : null}

                {!notUsedInArc ? (
                  <>
                    {hasInteractiveUsedFor && effectiveUsedFor ? (
                      <UsedForSection
                        {...effectiveUsedFor}
                        highlighted={focusSection === "used-for"}
                        changingPlan={changingPlan}
                        onPlanClosed={() => setChangingPlanOf(null)}
                      />
                    ) : null}
                    {effectiveAgentUse && profileId ? (
                      <DetailSection
                        title="Agent access"
                        description="Whether your coding-harness agents may use this account."
                      >
                        <div className={cn(DETAIL_CARD, "px-4 py-2")} data-provider-detail-agent-use>
                          <AccountAgentUse
                            profileId={profileId}
                            accountName={displayName}
                            agentUse={effectiveAgentUse}
                            shortWarning={agentShortWarning}
                            busy={settingAgentUse || settingAccountUseKind === "agents"}
                            {...(effectiveOnSetAgentUse ? { onChange: effectiveOnSetAgentUse } : {})}
                          />
                        </div>
                      </DetailSection>
                    ) : null}
                    {(accountUses?.unattended || accountUses?.others) && profileId ? (
                      <AccountCapabilitiesSection
                        profileId={profileId}
                        accountName={displayName}
                        unattended={accountUses?.unattended}
                        others={accountUses?.others}
                        othersCanBill={lines.some((line) => billingCanCost(line.phrase))}
                        othersKinds={(effectiveUses ?? []).map((row) => row.kind)}
                        busyKind={settingAccountUseKind}
                        disabled={extensionNotInstalled}
                        onSetUse={
                          effectiveOnSetAccountUse
                            ? (kind, allowed) => effectiveOnSetAccountUse(kind, allowed)
                            : undefined
                        }
                      />
                    ) : null}
                  </>
                ) : null}

                {hasTrainingSection ? (
                  <AccountTrainingSection
                    vendorName={title}
                    training={effectiveTraining}
                    fallbackDataPageUrl={fallbackDataPageUrl}
                  />
                ) : null}

                {!hasInteractiveUsedFor ? billingNode : null}
                {effectiveOwnerBilling && profileId ? (
                  <div className={cn(DETAIL_CARD, "px-4 py-2")} data-provider-detail-owner-billing>
                    <AccountOwnerBilling
                      profileId={profileId}
                      accountName={resolvedCustomName ?? defaultName ?? title}
                      ownerBilling={effectiveOwnerBilling}
                      models={providerModels}
                      busy={settingOwnerBilling}
                      busyModel={settingOwnerBillingModel}
                      {...(effectiveOnSetOwnerBilling ? { onSetConnection: effectiveOnSetOwnerBilling } : {})}
                      {...(effectiveOnSetModelOwnerBilling ? { onSetModel: effectiveOnSetModelOwnerBilling } : {})}
                      {...(effectiveOnClearModelOwnerBilling ? { onClearModelOverrides: effectiveOnClearModelOwnerBilling } : {})}
                    />
                  </div>
                ) : null}
                {!hasInteractiveUsedFor ? (
                  <CapabilitiesSection serves={effectiveUses?.map((use) => use.kind) ?? []} onlyHarness={onlyHarness} />
                ) : null}
              </div>
            ) : null}
            {factsColumn}
            {aboutRow}
          </div>
        </QuietScroller>
      </DialogContent>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A rename left open when the dialog closes is dropped, not shown again on the next open.
        if (!next) {
          setEditingName(false);
          setChangingPlanOf(null);
        }
        onOpenChange(next);
      }}
    >
      {profileId ? <WithAccountUsage profileId={profileId}>{body}</WithAccountUsage> : body(undefined)}
    </Dialog>
  );
}
