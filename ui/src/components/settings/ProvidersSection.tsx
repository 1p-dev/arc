import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ChevronDown, Loader2, Plus, Trash2, Key, Zap, Check, X, RefreshCw, ChevronLeft, SlidersHorizontal, Snowflake, UserX, Ban, Power, PowerOff, LogIn, MapPinOff } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
// The tile of an account's actions panel, shared with the kind pages' row options.
import { RowOptionTile as ProviderAccountActionItem } from "@/components/row-options/RowOptions";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import {
  invalidateProviderUsage,
  clearAccountCooldown,
  providerHealthIndicatesSignedOut,
  providerUsageIndicatesSignedOut,
  type ProviderIssue,
} from "@/gateway/providerUsage";
import { useProviderCooldowns, useProviderHealth, useProviderUsage } from "@/gateway/jobsApi";
import { accountTestFailureTitle, accountTestPassLine, testAccount } from "@/gateway/accountTest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { setupIdForProvider } from "@/components/setup/provider-defs";
import { providerDisplayName } from "@/lib/provider-display";
import { ProviderLogo } from "@/components/ProviderLogo";
import { usageBarColor } from "@/components/UsageBar";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { AccountRowName } from "@/components/settings/AccountRowName";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { UpdateRoutingButton } from "@/components/settings/UpdateRoutingButton";
import { MigrateConsentDialog } from "@/components/settings/MigrateConsentDialog";
import { DisconnectReferencesDialog } from "@/components/settings/DisconnectReferencesDialog";
import { referencesLeftOf, type ReferencesLeft } from "@/gateway/disconnectReferences";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import { planReorder, type OrderWrite } from "@/lib/providerAccountLists";
import { Notice, NoticeText } from "@/components/ui/notice";
import { AccountUsedForPanel, SummaryWithChevron } from "@/components/settings/used-for/AccountUsedForPanel";
import { groupUsedFor, usedForSummary } from "@/components/settings/used-for/usedForWords";
import { ProvidersBillLine } from "@/components/settings/used-for/ProvidersBillLine";
import { kindsWithNothingAutomatic } from "@/components/settings/used-for/quietKinds";
import { type AccountPlace, readUsedFor, setUsedForPlace, type UsedForAnswer } from "@/gateway/accountUsedFor";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { useRegisterAccountCount, useRegisterProviderAddTrigger } from "@/components/settings/provider-add-trigger";
// The choosing surfaces' shared presentation module owns availability copy and
// tones (ruling 23). This row states an ACCOUNT-scoped sentence the module's
// model-scoped one cannot, but the deadline FORMAT is the same fact on every
// surface, so it is imported rather than restated -- a 12-hour clock, or any
// other change, then moves everywhere at once.
import {
  availabilityToneClasses,
  formatAvailabilityUntil,
  GROUP_SWITCHED_OFF_ROW_CLASSES,
} from "@/lib/modelAvailability";
import { isDisableStanding } from "@/gateway/providerAccounts";
import { parseAccountNotes, type ProviderAccountNotes } from "@/lib/providerConnectCards";
import { ACCOUNT_KINDS, type AccountKind } from "@/lib/accountKind";
import { accountKindFor, type AccountKindEvidence } from "@/lib/providerAccountKind";
import { parseProviderLinks, type ProviderPageLinks } from "@/lib/provider-links";
import { accountDisplayName } from "@/lib/accountName";
import { configEntryRunsWithoutKey } from "@/lib/keyless-config-provider";
import { parseProviderOfferKinds, ROUTING_KIND_LABELS, type ProviderOfferKind, type RoutingKind } from "@/lib/provider-kinds";
import { cooldownSentence } from "@/lib/cooldown-copy";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";
import { signInNoAnswerMessage } from "@/lib/signInErrors";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { computerOf, machineSignInUsage, machineWeekWindow, parseMachineSignInRow, type MachineSignInRow } from "@/lib/machineSignIn";
import {
  MachineSignInIdentity,
  MachineSignInStatusChip,
  MachineWeekLeftBar,
} from "@/components/settings/machine-sign-in/MachineSignInRowParts";
import { MachineSignInFooter } from "@/components/settings/machine-sign-in/MachineSignInFooter";
import { AccountAgentUse } from "@/components/settings/agent-use/AccountAgentUse";
import { parseAgentUse, type AgentUseView } from "@/lib/agentUse";
import { AccountOwnerBilling } from "@/components/settings/owner-billing/AccountOwnerBilling";
import type { OwnerBillingModelItem } from "@/components/settings/owner-billing/ModelBillingOverrides";
import { setConnectionOwnerBilling, setModelOwnerBilling, setRouterOwnerBilling } from "@/gateway/ownerBillingApi";
import { parseOwnerBillingView, type OwnerBillingMode, type OwnerBillingView } from "@/lib/ownerBilling";
import { isCliProxyRouterProviderId } from "@/gateway/routerPanelApi";
import { routerDerivedRemoveAskOf, type RouterDerivedRemoveAsk } from "@/gateway/routerDerivedRemove";
import { PlayerOnePlanRemoveDialog } from "@/components/settings/PlayerOnePlanRemoveDialog";
import { RouterDerivedRemoveDialog } from "@/components/settings/RouterDerivedRemoveDialog";
import { playerOnePlanRemoveAskOf, type PlayerOnePlanRemoveAsk } from "@/gateway/playerOnePlanRemove";
import { RouterBillingSuggestion } from "@/components/settings/owner-billing/RouterBillingSuggestion";
import {
  parseRouterAccount,
  routerAccountTitle,
  routerBillingPlan,
  routerPlanName,
  type RouterAccountFacts,
  type RouterBillingPlan,
} from "@/lib/routerDerivedAccount";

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
  id: string;
  provider: string;
  source: "profile" | "env" | "config";
  type?: string;
  /** config rows: the entry holds no key (a keyless local endpoint). */
  keyless?: true;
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
  /** An account derived from one behind a CLIProxyAPI router (`cliproxy:a1`): the router's facts about it
   *  (onboard.status). It is named, switched off and removed in the router, not here. */
  routerAccount?: RouterAccountFacts;
};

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

/** The durations the disable menu offers. The operator asked for "2 hours" and
 *  "permanently" by name; the rest bracket them. `durationMs` omitted =
 *  permanent, which is how the RPC spells it. All sit inside the runtime's
 *  1 minute .. 1 year bounds. */
const DISABLE_DURATIONS: { label: string; durationMs?: number }[] = [
  { label: "For 1 hour", durationMs: 60 * 60_000 },
  { label: "For 2 hours", durationMs: 2 * 60 * 60_000 },
  { label: "For 8 hours", durationMs: 8 * 60 * 60_000 },
  { label: "For 24 hours", durationMs: 24 * 60 * 60_000 },
  { label: "Until I turn it back on" },
];

/** "Time left" on a cooldown tag. The rule lives in lib/duration; this keeps
 *  only the wording for a countdown that has run out, which is this surface's
 *  to choose ("expiring" reads better on a tag than "Now"). */
export function formatCooldownRemaining(until: number, now: number = Date.now()): string {
  return formatTimeUntil(until, now) || "expiring";
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** Subsidised subscriptions surfaced as one-tap chips in the empty state --
 *  the same four the cost warning calls out. `logo` is the ProviderLogo key;
 *  `setupId` is the ProviderSetupScreen def to open. */
const QUICK_ADD_PROVIDERS: { setupId: string; name: string; logo: string }[] = [
  { setupId: "claude-code", name: "Claude", logo: "anthropic" },
  { setupId: "codex", name: "ChatGPT", logo: "openai-codex" },
  { setupId: "xai", name: "xAI", logo: "xai" },
  { setupId: "kimi", name: "Kimi Code", logo: "kimi" },
];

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

/**
 * The account as the list, its Used for panel, the account window and the last
 * step name it: the operator's name for the connection, else the account's
 * email (shown in full, this is the operator's own page), else the provider's
 * name. One rule (`accountDisplayName`, pinned to the runtime's), so a key with
 * neither reads as its provider.
 */
function accountName(info: Pick<ProviderInfo, "provider" | "customName" | "account" | "routerAccount">): string {
  // An account behind a router is named as the router names it, unless the operator named it here.
  if (info.routerAccount && !info.customName?.trim()) {
    return routerAccountTitle(info.routerAccount, providerDisplayName(info.provider));
  }
  return accountDisplayName({
    accountName: info.customName,
    email: info.account?.email,
    providerName: providerDisplayName(info.provider),
  });
}

type AccountGroup = {
  position: "start" | "middle" | "end";
  kind: AccountKind | undefined;
  /** The first account's id: the group's own key. */
  id: string;
  /** Every account of the group, in order. */
  members: string[];
};

/** The type an account is grouped by: its provider and its kind. */
const accountTypeKey = (info: Pick<ProviderInfo, "provider" | "accountKind">) => `${info.provider}\u0000${info.accountKind ?? ""}`;

/**
 * Which accounts form a group, from the order they are already in. A group is
 * a run of two or more neighbours of one type; everything else is alone and
 * gets nothing.
 */
function accountGroups(ordered: readonly ProviderInfo[]) {
  const groups = new Map<string, AccountGroup>();
  let start = 0;
  while (start < ordered.length) {
    let end = start + 1;
    while (end < ordered.length && accountTypeKey(ordered[end]) === accountTypeKey(ordered[start])) end += 1;
    if (end - start >= 2) {
      const members = ordered.slice(start, end).map((member) => member.id);
      for (let i = start; i < end; i += 1) {
        const position = i === start ? "start" : i === end - 1 ? "end" : "middle";
        groups.set(ordered[i].id, { position, kind: ordered[i].accountKind, id: ordered[start].id, members });
      }
    }
    start = end;
  }
  return groups;
}

/**
 * The row's second line: the provider when the title is not already the provider
 * (a grouped row has the provider on its group's header), then the plan. The
 * email is the title's, never repeated here.
 */
function accountIdentity(info: ProviderInfo, grouped: boolean): string | undefined {
  const providerName = providerDisplayName(info.provider);
  const parts = [
    grouped || accountName(info) === providerName ? undefined : providerName,
    info.account?.planLabel ?? routerPlanName(info.routerAccount?.type, info.routerAccount?.plan),
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : undefined;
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
    "The Accounts page shows one card per connected account, with same-provider accounts grouped together. " +
    "Each card shows its sign-in type, default model, account and plan, plus test, refresh, turn-off and remove " +
    "controls. Turning an account off parks it for a chosen time or until it is turned back on: it stays " +
    "connected and signed in, nothing routes to it meanwhile, and reconnecting the account also turns it back " +
    "on. Its card then reads \"Off\" or \"Off until 14:00\" in the red-with-white of operator intent, with a one-click way back — deliberately " +
    "unlike the amber \"Cooling\" of a rate limit, which is transient and heals itself, or the red \"Signed " +
    "out\" of an expired sign-in, which means something broke: this means the operator chose it. A signed-out " +
    "card has its own one-click way back too, a Sign in again item in its account actions menu, and a card " +
    "whose last sign-in failed or never finished says so, with the reason and time, until dismissed. " +
    "Provider order chooses the implicit default model; account order chooses failover within one provider. " +
    "OAuth is interactive, while API-key and custom-provider lifecycle is available through the provider tools.",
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
}: ProvidersSectionProps = {}) {
  useAssistDefinition(PROVIDERS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // Per-provider in-flight MIGRATE (legacy env -> secure store), keyed by ProviderInfo.id.
  const [migrating, setMigrating] = useState<string | null>(null);
  // The env row whose Migrate is asking the data terms question first.
  const [migrateAsk, setMigrateAsk] = useState<ProviderInfo | null>(null);
  // The Add an account dialog: open, and what it opens on (the chooser, a card's
  // connect step with a reconnect's account and why, or an account's last step).
  const [addOpen, setAddOpen] = useState(false);
  const [addOpening, setAddOpening] = useState<AddAccountOpening>({ step: "choose" });
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  // Raw provider error strings, folded away by default. They are the text a
  // support thread needs and the text nobody reading the page wants: keeping
  // them open put a third line of small red under the row and made a failure
  // look like a stack trace. Per-account, so opening one does not open all.
  const [testDetailOpen, setTestDetailOpen] = useState<Record<string, boolean>>({});
  const [detailProvider, setDetailProvider] = useState<ProviderInfo | null>(null);
  // Per-account cooldowns (keyed by profileId == ProviderInfo.id), polled from
  // the cheap cooldowns.list RPC. A cooled account shows a tag in place of its
  // Test button; the engine skips it until it recovers.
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
  // Operator disable (canon availability, rulings 19/21): durable intent on the
  // ACCOUNT row, deliberately NOT a failure state. `disablingAccount` is the
  // in-flight write; `disableMenuFor` is the open duration popover.
  const [disablingAccount, setDisablingAccount] = useState<string | null>(null);
  const [switchingProvider, setSwitchingProvider] = useState<string | null>(null);
  const [disableMenuFor, setDisableMenuFor] = useState<string | null>(null);
  // The single per-row actions menu (ruling: one "..." trigger replaces the
  // 4-5 icon buttons that used to repeat on every grouped account row).
  // `disableMenuFor` doubles as this menu's "Turn off" drill-down step while
  // it is open for the same row.
  const [actionsMenuFor, setActionsMenuFor] = useState<string | null>(null);
  // A refresh-time auth issue means the stored sign-in can no longer refresh
  // itself. Router health is the provider-agnostic authority; usage remains a
  // compatibility source for providers whose usage reader already surfaced it.
  // Transient refresh failures retain last-good data and stay retryable.
  const { data: providerUsage } = useProviderUsage();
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
    return map;
  }, [accountIssues, providerUsage]);

  // Provider priority (Model Router): when no model selections are made,
  // providers are chosen in this order. Drag a card to change it; saved to
  // the routing store (read-modify-write so rules/lists are preserved).
  const routingApi = useRoutingApi();
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  // Per-provider account (auth-profile) failover order, keyed by provider id ->
  // ordered profile ids (e.g. anthropic -> ["anthropic:default", "anthropic:23a..."]).
  // The same order resolveAuthProfileOrder + the model-fallback engine consume,
  // so reordering accounts here changes which account the engine tries first.
  const [accountOrder, setAccountOrder] = useState<Record<string, string[]>>({});

  // What each stored account is used for, kind by kind: the runtime's answer
  // (providers.usedFor), read with the accounts and drawn as it comes.
  const [usedFor, setUsedFor] = useState<Record<string, UsedForAnswer>>({});
  // Per-provider listed models for the per-model billing override drawer (fetched only when a configurable connection is present).
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, OwnerBillingModelItem[]>>({});
  // The Used for panels the operator opened or closed; the rest open by themselves when a use can bill.
  const [panelOpen, setPanelOpen] = useState<Record<string, boolean>>({});
  // A group's Used for line, open: every account of it shows its own panel, so a switch is always on one account.
  const [groupPanelOpen, setGroupPanelOpen] = useState<Record<string, boolean>>({});
  // An account a link named (`?account=<id>`) or the top line's Show: its panel opens and it comes into view.
  const [focusAccount, setFocusAccount] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get("account");
    } catch {
      return null;
    }
  });
  const purposes = useModelPurposes();

  const fetchProviders = useCallback(async () => {
    try {
      const [statusRes, configRes] = await Promise.all([
        gw.request("onboard.status", {}),
        gw.request("config.get", {}),
      ]);
      // A transient failed status read is not evidence that every provider was
      // removed. Retain the last complete snapshot until an authoritative read
      // succeeds, otherwise a short gateway/cache race collapses the whole list.
      if (!statusRes.ok) return;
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
          ownerBilling: rawOwnerBilling,
          routerAccount: rawRouterAccount,
          ...rest
        } = row;
        const routerAccount = parseRouterAccount(rawRouterAccount);
        const machineSignIn = parseMachineSignInRow(rawMachine);
        const agentUse = parseAgentUse(rawAgentUse);
        const ownerBilling = parseOwnerBillingView(rawOwnerBilling);
        const notes = parseAccountNotes(catalogueAccount);
        const links = parseProviderLinks(catalogueLinks);
        const kinds = parseProviderOfferKinds(catalogueKinds);
        const lastSignIn = parseLastSignIn(rawLastSignIn);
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
          ...(ownerBilling ? { ownerBilling } : {}),
          ...(routerAccount ? { routerAccount } : {}),
        };
      });
      const statusAccountOrder = statusPayload.accountOrder ?? {};

      // Detect custom models.providers entries not in onboard.status.
      // WORKAROUND: runtime doesn't report env-var-only provider plugins
      // in onboard.status. Remove when Player One fixes this upstream.
      if (configRes.ok) {
        const cfg = (configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }).config;
        const customProviders = cfg?.models?.providers ?? {};
        const known = new Set(list.map((p) => p.provider));
        // inject-curated-models writes KEYLESS anthropic/openai/openai-codex
        // entries on every boot so the curated default models stay dispatchable.
        // They are NOT user-managed providers: listing them here makes them look
        // removable, but the next boot re-injects them -- the "I deleted ChatGPT
        // and it came back" bug. Skip the curated ids. A config entry holds no
        // key (an inline key is retired, plan one-provider-connection, phase 7):
        // a keyed endpoint is listed through its connection's row above, and a
        // config-only entry is listed only when it runs with no key, as
        // checkOnboardStatus counts it.
        const curatedProviderIds = new Set(["anthropic", "openai", "openai-codex"]);
        for (const [id, entry] of Object.entries(customProviders)) {
          if (!known.has(id) && entry && typeof entry === "object") {
            if (curatedProviderIds.has(id) || !configEntryRunsWithoutKey(id, entry)) continue;
            const row = { provider: id, source: "env" as const, type: "api_key", keyless: true as const };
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

      // What each stored account is used for. A failed read leaves that
      // account's panel out rather than drawing a guess.
      const profileIds = deduped.filter((row) => row.source === "profile").map((row) => row.id);
      const answers = await Promise.all(profileIds.map((id) => readUsedFor(gw, id).catch(() => undefined)));
      const nextUsedFor: Record<string, UsedForAnswer> = {};
      for (const answer of answers) {
        if (answer) nextUsedFor[answer.profileId] = answer;
      }

      setProviders(deduped);
      setUsedFor(nextUsedFor);
      setAccountOrder(statusAccountOrder);
      if (deduped.some((row) => row.ownerBilling)) {
        try {
          const modelsRes = await gw.request("models.list", {});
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
        } catch {
          // Model list unavailable: per-model overrides still list any stored overrides.
        }
      }
      try {
        const table = await routingApi.getTable();
        setProviderOrder(table.providerOrder ?? []);
      } catch {
        // Routing store unavailable: order editing simply stays load-ordered.
      }
    } finally {
      setLoading(false);
    }
  }, [gw, routingApi]);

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

  /**
   * Account cards sorted by (1) provider priority then (2) per-provider account
   * order. Unlisted providers / accounts keep load order, after the ranked ones.
   * Both levels matter: the flat list is grouped by provider, and within a
   * provider the accounts read top-to-bottom in the fallback order the engine
   * uses. The sort is stable, so equal-rank cards keep their load order.
   */
  const orderedProviders = (() => {
    const providerRank = new Map(providerOrder.map((id, i) => [id, i]));
    const rankProvider = (p: ProviderInfo) =>
      providerRank.get(p.provider) ?? providerOrder.length;
    const rankAccount = (p: ProviderInfo) => {
      const order = accountOrder[p.provider];
      if (!order) return Number.MAX_SAFE_INTEGER;
      const idx = order.indexOf(p.id);
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    return [...providers].sort((a, b) => {
      const byProvider = rankProvider(a) - rankProvider(b);
      if (byProvider !== 0) return byProvider;
      return rankAccount(a) - rankAccount(b);
    });
  })();

  // One list of accounts, in the order they are tried. Where each is used, kind
  // by kind, is its Used for panel; a move here writes an order and nothing else.
  const providerById = new Map(orderedProviders.map((row) => [row.id, row]));
  // Groups are accounts of the same TYPE (provider plus account kind) that sit
  // next to each other in the order: two or more make a group, with a header
  // that names the type and a chain between its rows. One alone, or two of a
  // type with another between them, are not grouped: the order is never
  // re-sorted to make a group. So "xAI subscription" and "xAI API" are two rows
  // of their own, not xAI's group.
  const groupOf = accountGroups(orderedProviders);
  // An account that bills per use says so beside its kind, in the shared chip: from the runtime's Used for answer
  // (every use it serves bills per use), never from the kind tag. A group whose accounts all do says it once, on its
  // header beside the kind, and its rows do not repeat it.
  const billsPerUse = (id: string): boolean => {
    const rows = usedFor[id]?.rows ?? [];
    return rows.length > 0 && rows.every((use) => use.phrase === "pay_per_use");
  };
  const groupBillsPerUse = (group: AccountGroup | undefined): boolean => group !== undefined && group.members.every(billsPerUse);
  const accountRows: RoutingRow[] = orderedProviders.map((row) => {
    const group = groupOf.get(row.id);
    return {
      id: row.id,
      place: "routable" as const,
      name: accountName(row),
      provider: row.provider,
      account: accountIdentity(row, group !== undefined),
      // A group's kind is on its header; a lone row carries its own.
      ...(group ? {} : { accountKind: row.accountKind }),
      ...(billsPerUse(row.id) && !groupBillsPerUse(group) ? { accountBilling: "pay_per_use" as const } : {}),
      ...(group ? { group: group.position } : {}),
      ...(row.migratable ? { note: "Legacy env key" } : {}),
      // A whole provider switched off wears the heavier grey; it informs and blocks nothing.
      ...(row.providerSwitchedOff ? { surfaceClassName: GROUP_SWITCHED_OFF_ROW_CLASSES } : {}),
    };
  });

  // A move writes through the operator's own RPCs: the accounts' order (the
  // credential store) or the providers' order (the routing store,
  // read-modify-write so rules and lists are preserved).
  const [movingAccount, setMovingAccount] = useState(false);
  // The account whose name is being edited on its row, if any.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const writeOrder = useCallback(
    async (order: OrderWrite) => {
      if (order.kind === "accounts") {
        const res = await gw.request("providers.setAccountOrder", { provider: order.provider, order: order.order });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        return;
      }
      const table = await routingApi.getTable();
      await routingApi.setTable({ ...table, providerOrder: order.order });
    },
    [gw, routingApi],
  );
  const handleListMove = useCallback(
    async (move: RoutingMove) => {
      const order = planReorder(orderedProviders, orderedProviders, move.from.index, move.to.index);
      if (!order) return;
      // Show the move at once; the runtime's answer replaces it on the next read.
      if (order.kind === "accounts") setAccountOrder((prev) => ({ ...prev, [order.provider]: order.order }));
      else setProviderOrder(order.order);
      setMovingAccount(true);
      try {
        await writeOrder(order);
        toast.success(order.kind === "accounts" ? "Account order saved." : "Provider order saved.");
      } catch (err) {
        toast.error(`Couldn't save that move: ${err instanceof Error ? err.message : String(err)}`);
        void loadProviders();
      } finally {
        setMovingAccount(false);
      }
    },
    [orderedProviders, writeOrder, loadProviders],
  );

  // One switch of an account's Used for panel. The panel shows the switch where
  // it was moved while this writes; the runtime's answer, read back after the
  // write whether it took or not, is what the page draws next.
  const switchUse = useCallback(
    async (p: ProviderInfo, kind: RoutingKind, place: AccountPlace): Promise<void> => {
      try {
        const { clearedAllowed } = await setUsedForPlace(gw, { profileId: p.id, kind, place });
        if (clearedAllowed.length > 0) {
          const count = clearedAllowed.length === 1 ? "1 model" : `${clearedAllowed.length} models`;
          toast.success(
            `${count} allowed one by one for ${ROUTING_KIND_LABELS[kind]} on ${providerDisplayName(p.provider)} switched off with it.`,
          );
        }
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      }
      const fresh = await readUsedFor(gw, p.id).catch(() => undefined);
      setUsedFor((prev) => {
        if (fresh) return { ...prev, [p.id]: fresh };
        // No answer: the account's panel goes rather than show a switch the runtime did not confirm.
        const { [p.id]: _gone, ...rest } = prev;
        return rest;
      });
    },
    [gw],
  );

  // A plan account the runtime names as covering a kind, as the list names it.
  const nameOfAccount = useCallback(
    (profileId: string): string | undefined => {
      const row = providers.find((entry) => entry.id === profileId);
      return row ? accountName(row) : undefined;
    },
    [providers],
  );

  // The top line reads every account's rows; the kinds nothing is used for
  // automatically are the runtime's lists (models.purposes), and chat's is the
  // accounts' own answer for chat.
  const billLineAccounts = orderedProviders.flatMap((row) => {
    const answer = usedFor[row.id];
    return answer ? [{ profileId: row.id, name: accountName(row), rows: answer.rows }] : [];
  });
  // Every account on the page has the runtime's answer: a legacy key or a
  // failed read is no evidence that nothing bills, nor that chat has nothing.
  const usedForComplete = providers.every((row) => row.keyless === true || usedFor[row.id] !== undefined);
  const quietKinds = kindsWithNothingAutomatic({
    purposes: purposes.purposes,
    served: billLineAccounts.flatMap((account) => account.rows.map((row) => row.kind)),
    // Chat's answer is the accounts' own; a keyless endpoint has no account and serves chat by itself.
    chatHasAutomaticAccount:
      !usedForComplete ||
      providers.some((row) => row.keyless === true) ||
      Object.values(usedFor).some((answer) => answer.rows.some((row) => row.kind === "chat" && row.routable)),
  });

  const showAccount = useCallback((profileId: string) => {
    setPanelOpen((prev) => ({ ...prev, [profileId]: true }));
    setFocusAccount(profileId);
  }, []);
  // Bring the named account into view once its row is drawn.
  useEffect(() => {
    if (!focusAccount || !providerById.has(focusAccount)) return;
    setPanelOpen((prev) => (prev[focusAccount] ? prev : { ...prev, [focusAccount]: true }));
    const row = document.querySelector(`[data-routing-row="${focusAccount.replace(/["\\]/g, "\\$&")}"]`);
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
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

  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A removal that would disconnect a provider while things still name it answers with the list and removes
  // nothing; it is asked about here, and "Disconnect anyway" sends the same removal with the list's fingerprint.
  const [referencesAsk, setReferencesAsk] = useState<{
    profileId: string;
    name: string;
    left: ReferencesLeft;
    removeDerivedCount?: number;
  } | null>(null);
  // Removing a router connection's own account takes the accounts derived from it: asked here, and "Remove all"
  // sends the same removal with their count.
  // A references answer already given in this removal is carried on, so it isn't asked twice (S6, review P3-2).
  const [derivedAsk, setDerivedAsk] = useState<{
    profileId: string;
    name: string;
    ask: RouterDerivedRemoveAsk;
    acknowledgeReferences?: string;
  } | null>(null);

  // Removing a Player One AI plan account asks once, in the runtime's words (it may be the only AI); "Remove" sends the
  // same removal confirmed, with any references answer already given carried on.
  const [planAsk, setPlanAsk] = useState<{
    profileId: string;
    name: string;
    ask: PlayerOnePlanRemoveAsk;
    acknowledgeReferences?: string;
  } | null>(null);

  const removeAccount = useCallback((profileId: string, opts: { acknowledgeReferences?: string; removeDerivedCount?: number; confirmPlayerOnePlanRemove?: boolean } = {}) => {
    void (async () => {
      setRemoving(profileId);
      try {
        const provider = providers.find(p => p.id === profileId);
        const isConfigProvider = profileId.endsWith(":config");
        const ack = {
          ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
          ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          ...(opts.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
        };
        const askAbout = (res: { ok: boolean; payload?: unknown }): boolean => {
          const left = referencesLeftOf(res);
          if (!left) return false;
          setReferencesAsk({
            profileId,
            name: provider ? accountName(provider) : providerDisplayName(left.from),
            left,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          });
          return true;
        };

        if (isConfigProvider && provider) {
          // Provider CONNECTION lives in the runtime providers store now; the
          // config-resolution overlay re-injects any store provider the config
          // lacks. So removing it from config alone makes it "come back" on the
          // next read -- delete it from the store FIRST so it stays gone. Then
          // the config.patch below clears any lingering config copy (transition).
          const deleted = await gw.request("providers.delete", { id: provider.provider, ...ack }).catch(() => undefined);
          if (deleted && askAbout(deleted)) return;
          // The connection holds Player One AI's plan accounts: removing it asks first, as the account's removal does.
          const plan = deleted ? playerOnePlanRemoveAskOf(deleted) : undefined;
          if (plan) {
            setPlanAsk({
              profileId,
              name: accountName(provider),
              ask: plan,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
            });
            return;
          }
          // Config-based provider: remove from models.providers via config.patch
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
              setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
            } else {
              showRemoveError(provider.provider, patchRes.error?.message);
            }
          }
        } else {
          const res = await gw.request("onboard.auth.remove", { profileId, ...ack });
          if (askAbout(res)) return;
          const plan = playerOnePlanRemoveAskOf(res);
          if (plan) {
            setPlanAsk({
              profileId,
              name: provider ? accountName(provider) : profileId,
              ask: plan,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
            });
            return;
          }
          const derived = routerDerivedRemoveAskOf(res);
          if (derived) {
            setDerivedAsk({
              profileId,
              name: provider ? accountName(provider) : profileId,
              ask: derived,
              ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
            });
            return;
          }
          if (res.ok) {
            // The router's own account takes the accounts derived from it; the next read confirms.
            if (opts.removeDerivedCount !== undefined) void loadProviders();
            setProviders(prev => prev.filter(p => p.id !== profileId));
            setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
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
  }, [gw, providers, loadProviders]);

  const handleRemoveClick = useCallback((profileId: string) => {
    if (confirmRemove === profileId) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmRemove(null);
      removeAccount(profileId);
    } else {
      setConfirmRemove(profileId);
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = setTimeout(() => setConfirmRemove(null), 3000);
    }
  }, [confirmRemove, removeAccount]);

  const handleClearCooldown = useCallback(async (p: ProviderInfo) => {
    setClearingCooldown(p.id);
    try {
      // Clear ONLY this account (by profileId == p.id). Never pass it as
      // `provider` -- that branch wipes every account of the provider.
      await clearAccountCooldown(gw, p.id);
      invalidateProviderUsage(); // nudge the cooldown poll + usage chips to refetch now
      toast.success(`${providerDisplayName(p.provider)} cooldown cleared`);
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
  // no second one is made. The card asks for this account's key again, but the address is the router's, not the
  // account's: every other account on it, and its linked management key, move with it. The card names them and
  // asks once before it saves.
  const openAddress = useCallback(
    (p: ProviderInfo) => {
      const others = providers
        .filter((other) => other.provider === p.provider && other.id !== p.id && other.source === "profile")
        .map((other) => accountName(other));
      setDetailProvider(null);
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

  // The page title's own "Add an account" button (Settings.tsx's PageHeader
  // actions) opens this same dialog; hidden while the list is empty, since
  // the empty state carries its own quick-add CTA. Memoized: the registered
  // function's identity must stay stable across renders, or re-registering
  // it on every render loops with the provider's own state update.
  const providersPresent = providers.length > 0;
  const addProviderTrigger = useMemo(
    () => (providersPresent ? () => openModal() : null),
    [providersPresent, openModal],
  );
  useRegisterProviderAddTrigger(addProviderTrigger);
  useRegisterAccountCount(embedded || loading || accountRows.length === 0 ? null : accountRows.length);

  // The row of an account whose last step was closed early offers it again, in the same dialog.
  const openStep = useCallback((p: ProviderInfo) => {
    setAddOpening({ step: "used-for", profileId: p.id, accountName: accountName(p) });
    setAddOpen(true);
  }, []);

  const [refreshing, setRefreshing] = useState<string | null>(null);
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
      openModal(setupIdForProvider(p), p.id);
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
    const reason = res.error?.message ?? "Player One gave no reason";
    setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refresh failed: ${reason}`, ok: false } }));
    openModal(setupIdForProvider(p), p.id, `Refreshing this account failed: ${reason}. Sign in again to reconnect it.`);
  }, [gw, openModal, loadProviders]);

  const dismissRefreshMsg = useCallback((profileId: string) => {
    setRefreshMsg((prev) => { const next = { ...prev }; delete next[profileId]; return next; });
  }, []);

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
  }, [loadProviders]);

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
      setDetailProvider((current) => (current ? applyName(current) : current));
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

  // An account's "Let my agents use it" switch (A-1127-11): the operator's own call, recorded as theirs.
  const [settingAgentUse, setSettingAgentUse] = useState<string | null>(null);
  const handleSetAgentUse = useCallback(
    async (p: ProviderInfo, allowed: boolean) => {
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
    [gw],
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

  // The router connection's own account window offers the accounts behind the router that are subscription
  // sign-ins In your plan at once (router full integration S6). The write is bound to the list the confirm showed
  // (review P3-1): when it changed since, nothing is written, the page reads again and the confirm asks again.
  const applyRouterBilling = useCallback(
    async (connectionProfileId: string, plan: RouterBillingPlan): Promise<"changed" | undefined> => {
      const listed = [...plan.flat, ...plan.unset, ...plan.chosen];
      const set = plan.flat.map((account) => account.profileId);
      try {
        const result = await setRouterOwnerBilling(gw, {
          connectionProfileId,
          shown: listed.map((account) => ({
            profileId: account.profileId,
            digest: account.routerAccount.billingDigest ?? "",
          })),
          set,
        });
        if (result.changed) {
          toast.error("The accounts behind this router changed since you looked. Check the list again.");
          await loadProviders();
          return "changed";
        }
        if (result.failed.length > 0) {
          toast.error(`Couldn't set ${result.failed.length === 1 ? "1 account" : `${result.failed.length} accounts`} to In your plan.`);
        } else {
          toast.success(`${result.set.length === 1 ? "1 account" : `${result.set.length} accounts`} set to In your plan.`);
        }
      } catch {
        toast.error(`Couldn't set ${set.length === 1 ? "1 account" : `${set.length} accounts`} to In your plan.`);
      }
      await loadProviders();
      return undefined;
    },
    [gw, loadProviders],
  );
  // The accounts derived from a router, when `row` is that router's own account (the one they say they come from) and
  // it has a billing setting; nothing otherwise, so a hand-made key account's window never offers it (review P3-3).
  const routerDerivedOf = (row: ProviderInfo): ProviderInfo[] =>
    row.source === "profile" && !row.routerAccount && row.ownerBilling
      ? providers.filter(
          (other) =>
            other.provider === row.provider && other.source === "profile" && other.routerAccount?.from === row.id,
        )
      : [];

  const handleDisableAccount = useCallback(
    async (p: ProviderInfo, durationMs?: number) => {
      setDisableMenuFor(null);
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
    async (provider: string, nextEnabled: boolean) => {
      const key = provider.toLowerCase();
      setSwitchingProvider(key);
      try {
        const res = await gw.request("providers.setEnabled", { id: provider, enabled: nextEnabled });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        // Optimistic: the runtime broadcasts config.changed, which re-runs
        // fetchProviders, but the switch should not lag a round trip.
        setProviders((prev) =>
          prev.map((row) =>
            row.provider.toLowerCase() === key ? { ...row, providerSwitchedOff: !nextEnabled } : row,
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

  /**
   * One account's parts in the list: the provider's own band above the first
   * account of each provider (header), what the row adds beside its name
   * (status chips, the week's meter, the actions), and what sits under it (the
   * last step offered again, the Used for panel, then refresh, sign-in and
   * test results). The row's name, logo and kind are the list's own.
   */
  // A group's accounts share a type, so they mostly share what they are used for: said once, for the group, and only
  // an account that differs says how.
  const groupLines = new Map<string, ReturnType<typeof groupUsedFor>>();
  for (const group of groupOf.values()) {
    if (!groupLines.has(group.id)) groupLines.set(group.id, groupUsedFor(group.members.map((id) => usedFor[id])));
  }

  const accountRowParts = (p: ProviderInfo, index: number) => {
    const providerName = providerDisplayName(p.provider);
    const test = testResults[p.id] ?? { status: "idle" as const };
    // Operator intent outranks every failure state for what the row
    // REPORTS (canon availability precedence): while you have this
    // account off, "you turned it off" is the honest reason it is not
    // serving, not whatever the failure bookkeeping also noticed.
    const operatorDisabled = standingOperatorDisable(p);
    // An account behind a router that the router's own panel switched off: also someone's intent, so it takes the
    // status slot the way Off does (Off, the operator's own call here, still wins).
    const routerSwitchedOff = !operatorDisabled && p.routerAccount?.disabledInRouter === true;
    // A group is accounts of one TYPE (provider and kind), two or more side by
    // side; its header, drawn above the group's first account, names the type
    // and carries the provider's switch. An account alone in its type has no
    // header and is never drawn as if it belonged to the group above.
    const group = groupOf.get(p.id);
    const isGroupHead = group?.position === "start";
    // Consumed, never derived: the runtime normalises aliased ids once.
    const providerSwitchedOff = p.providerSwitchedOff === true;
    // A rate limit reaches this row by two routes (providers.health as an
    // account issue with no `until`, cooldowns.list with one); the cooldown
    // tag wins for the reasons a cooldown covers, and an account the operator
    // switched off says only that.
    const accountIssue =
      signedOutAccounts[p.id] || operatorDisabled || routerSwitchedOff || providerSwitchedOff
        ? undefined
        : accountIssues[p.id];
    const cooldownSaysIt =
      !!cooldowns[p.id] &&
      !operatorDisabled &&
      (accountIssue?.reason === "rate_limit" || accountIssue?.reason === "overloaded");
    // A sign-in held on a computer (Google Antigravity): its usage is the entry read on its computer, and its bars
    // say what is left.
    const machine = p.machineSignIn;
    const machineUsage = machine ? machineSignInUsage(providerUsage?.providers, { profileId: p.id, nodeId: machine.nodeId }) : undefined;
    const machineComputer = machine ? computerOf(machine, machineUsage) : "";
    const machineWeek = machineUsage ? machineWeekWindow(machineUsage.windows ?? []) : undefined;
    // Short weekly-quota bar, for whichever providers report one.
    const weekWindow = machine
      ? undefined
      : providerUsage?.providers
          ?.find((snap) => snap.profileId === p.id)
          ?.windows?.find((w) => w.label === "Week");
    const answer = usedFor[p.id];
    // The last step of adding it was closed early: what can bill is held off
    // until the operator chooses, and the row offers the step again.
    const stepOffered = p.source === "profile" && (p.placeStepOpen === true || answer?.stepOpen === true);

    const groupSharedLine = isGroupHead && group ? groupLines.get(group.id)?.shared : undefined;
    const header = isGroupHead ? (
      /* The group's own band, above its first account: the type's name (the
         provider, then the kind tag every row of the group shares) and the
         provider's switch, title left and switch right. When the provider is
         off this is where "Off" is said once. */
      <div data-group-header>
      <div
        className={cn(
          "flex items-center gap-2 px-3 pb-0.5 pt-3",
          providerSwitchedOff && GROUP_SWITCHED_OFF_ROW_CLASSES,
        )}
        data-account-group={p.provider}
      >
        <span
          className={cn("min-w-0 truncate text-sm font-semibold", providerSwitchedOff ? "text-muted-foreground" : "text-foreground")}
          data-provider-band={p.provider}
        >
          {providerName}
        </span>
        <AccountKindLabel kind={group?.kind} />
        {groupBillsPerUse(group) ? <BillingChip phrase="pay_per_use" /> : null}
        <div className="ml-auto flex shrink-0 items-center gap-2">
                    {providerSwitchedOff && (
                      /* Sits immediately LEFT of the switch (operator
                         placement): the state and the control that changes it
                         read as one unit, rather than the label drifting off
                         beside the title. Same chip the account rows use --
                         the weight it carries one level down. */
                      <span
                        className={`flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-xs font-medium ${availabilityToneClasses(
                          "intent",
                        )}`}
                        title={`You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run, though they stay listed so you can see what is off.`}
                      >
                        <Ban className="h-3.5 w-3.5 shrink-0" />
                        Off
                      </span>
                    )}
                  <Switch
                    checked={!providerSwitchedOff}
                    disabled={switchingProvider === p.provider.toLowerCase()}
                    onCheckedChange={(next) => void handleToggleProvider(p.provider, next)}
                    aria-label={`${providerName}: ${providerSwitchedOff ? "off" : "on"}. Switch the whole provider ${providerSwitchedOff ? "on" : "off"}.`}
                    title={
                      providerSwitchedOff
                        ? `You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run, though they stay listed so you can see what is off.`
                        : `Switch ${providerName} off. Its models stay listed but nothing will run on them.`
                    }
                  />
        </div>
      </div>
        {groupSharedLine && group ? (
          /* What the group is used for, once: its accounts share a type, so they
             share the answer. Opening it opens each account's own panel under
             that account, so a switch always changes the one account it sits on. */
          <div className="px-3 pb-1 text-xs" data-group-used-for={group.id}>
            <button
              type="button"
              aria-expanded={groupPanelOpen[group.id] === true}
              onClick={() => setGroupPanelOpen((prev) => ({ ...prev, [group.id]: !prev[group.id] }))}
              className="-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
            >
              <SummaryWithChevron
                text={usedForSummary(groupSharedLine)}
                open={groupPanelOpen[group.id] === true}
              />
            </button>
          </div>
        ) : null}
      </div>
    ) : null;

    const controls = (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
                      {!group && providerSwitchedOff && (
                        /* The provider's switch lives on a group's header, and an
                           account alone in its type has none. A provider switched
                           off must stay reachable from here (the recovery
                           guarantee), so the way back is on the row. */
                        <button
                          type="button"
                          disabled={switchingProvider === p.provider.toLowerCase()}
                          onClick={() => void handleToggleProvider(p.provider, true)}
                          className="inline-flex h-8 items-center rounded-full bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:min-h-11"
                          title={`You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run.`}
                        >
                          {`Switch ${providerName} on`}
                        </button>
                      )}
                      {accountIssue && !cooldownSaysIt && (
                        /* THIS is the "ChatGPT is busy" line the operator could
                           not see: a 10px red string with no ground, tucked
                           under the account identity. The per-account cooldown
                           TAG in the action strip is a different element and
                           was already restyled; an overloaded account reports
                           through providers.health as an account ISSUE and
                           lands here instead. Same red-with-white label at the
                           same scale as the Off tag, so a state that stops the
                           account working is legible at a glance. */
                        <div
                          className={`mt-1 inline-flex h-6 max-w-full items-center gap-1 self-start rounded px-1.5 text-xs font-medium ${availabilityToneClasses(
                            "intent",
                          )}`}
                          title={`${accountIssue.title}. ${accountIssue.message}`}
                        >
                          <span className="truncate">{accountIssue.title}</span>
                        </div>
                      )}
                    {/* The row keeps only its STATUS chips visible -- Off,
                        Signed out, Cooling -- each stated once, in the
                        operator-intent weight it always had. Every action
                        that used to sit beside them as its own icon button
                        (migrate, turn back on, sign in again, turn off, test,
                        refresh, remove) now lives behind the single "..."
                        trigger's panel, so a grouped list of linked accounts
                        doesn't repeat 4-5 icon buttons per row. */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {/* A reserved width, empty or not: at most one of the three
                          chips below ever shows, and without a reserved slot
                          for "none of them" the week bar after it would sit
                          hard against the menu on a quiet row and further out
                          on a row with a chip -- the same drift the bar's own
                          fixed label column already fixes on the other side.
                          A floor, not a cap, and the chip never wraps: a fixed
                          7.5rem broke "Cooling 2h 44m" onto two lines that
                          spilled out of its 28px chip. This strip sits at the
                          row's right end, so a wider chip grows the slot to its
                          left and the bar and the menu stay where they are. */}
                      <span className="flex items-center whitespace-nowrap sm:min-w-[7.5rem] sm:shrink-0">
                      {/* Operator ruling: while the WHOLE provider is off, the
                          per-account Off tags come down -- the group states it
                          once, at the level the operator acted on, instead of
                          repeating it on every row. The account's own disable
                          is untouched underneath and its tag returns the moment
                          the provider comes back on. */}
                      {operatorDisabled && !providerSwitchedOff && (
                        <span
                          className={`flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium ${availabilityToneClasses("intent")}`}
                          title={
                            (operatorDisabled.until === null
                              ? "You turned this account off. It stays off until you turn it back on."
                              : `You turned this account off until ${formatAvailabilityUntil(
                                  operatorDisabled.until,
                                )}. It comes back on by itself then.`) +
                            " Nothing routes to it meanwhile. Reconnecting the account also turns it back on." +
                            (operatorDisabled.note ? ` Note: ${operatorDisabled.note}` : "")
                          }
                        >
                          <Ban className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">
                            {operatorDisabled.until === null
                              ? "Off"
                              : `Off until ${formatAvailabilityUntil(operatorDisabled.until)}`}
                          </span>
                        </span>
                      )}
                      {routerSwitchedOff && !providerSwitchedOff && (
                        <span
                          className={`flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium ${availabilityToneClasses("automatic")}`}
                          title="Switched off in the router's own panel. Turn it back on there."
                          data-router-disabled={p.id}
                        >
                          <PowerOff className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">Disabled in CLIProxyAPI</span>
                        </span>
                      )}
                      {/* Keep the signed-out state visible, but do not let a
                          cached usage snapshot veto the exact-account probe.
                          providers.probe is pinned to this profile and cannot
                          rotate to a healthy sibling, so Test is now an honest
                          way to re-check a credential after reconnect. */}
                      {/* A sign-in held on a computer says what the last read there found. */}
                      {machine && !operatorDisabled ? (
                        <MachineSignInStatusChip status={machine.status} computer={machineComputer} />
                      ) : null}
                      {!operatorDisabled && !routerSwitchedOff && !p.needsAddress && signedOutAccounts[p.id] && (
                        <span
                          className="flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium text-destructive bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))]"
                          title="This account's sign-in has expired and can no longer refresh itself. Sign in again to use it."
                        >
                          <UserX className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">Signed out</span>
                        </span>
                      )}
                      {/* Solid red with white text, at the same scale as the
                          "Off until" tag -- OPERATOR RULING: the tinted amber
                          chip was too quiet to notice on a page you scan ("too
                          small ... should be a decent red label with white
                          writing"). Suppressed while the account is off or
                          signed out, same precedence as the Test/Clear-cooldown
                          choice below: one state wins the slot. */}
                      {/* A router saved without its address can reach nothing, so the row says so rather than
                          looking connected; it wins the slot over a cooldown, which it explains. */}
                      {!operatorDisabled && !routerSwitchedOff && p.needsAddress && (
                        <span
                          className="flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium text-destructive bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))]"
                          title="This router was saved without its address, so nothing can reach it. Set its address to use it."
                          data-needs-address={p.id}
                        >
                          <MapPinOff className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">Needs address</span>
                        </span>
                      )}
                      {!operatorDisabled && !routerSwitchedOff && !p.needsAddress && !signedOutAccounts[p.id] && cooldowns[p.id] && (
                        <span
                          className={`flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium ${availabilityToneClasses(
                            "intent",
                          )}`}
                          title={`${cooldownSentence(cooldowns[p.id].reason, cooldowns[p.id].until, nowMs)} Routing is skipping this account.`}
                        >
                          <Snowflake className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">
                            Cooling {formatCooldownRemaining(cooldowns[p.id].until, nowMs)}
                          </span>
                        </span>
                      )}
                      </span>

                      {/* The week window, short: no label, no reset line,
                          just the fill -- the full breakdown is one click
                          away in the detail modal. To the left of the "..."
                          trigger and the right of any status chip, so it
                          lands in the same spot on a grouped row or a
                          standalone one, "Claude Pro" or "Claude Max 20x"
                          alike. Only for providers that report one. */}
                      {machineWeek ? <MachineWeekLeftBar window={machineWeek} /> : null}
                      {weekWindow && (
                        <span
                          className="hidden h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:block"
                          role="meter"
                          title={`Week: ${Math.round(weekWindow.usedPercent)}% used`}
                          aria-label={`Week usage: ${Math.round(weekWindow.usedPercent)}% used`}
                          aria-valuenow={Math.round(weekWindow.usedPercent)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <span
                            className={`block h-full rounded-full ${usageBarColor(weekWindow.usedPercent)}`}
                            style={{ width: `${Math.max(0, Math.min(100, weekWindow.usedPercent))}%` }}
                          />
                        </span>
                      )}

                      <Popover
                        open={actionsMenuFor === p.id}
                        onOpenChange={(open) => {
                          setActionsMenuFor(open ? p.id : null);
                          if (!open) setDisableMenuFor(null);
                        }}
                      >
                        <PopoverTrigger asChild>
                          {/* Its own glyph: the grip's menu (a click on the grip) is the one that moves the row. */}
                          <button
                            className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11"
                            aria-label={`${providerName} account actions`}
                            title="Test, refresh, turn off or remove this account"
                          >
                            <SlidersHorizontal className="size-4" aria-hidden="true" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="end" arrow className="w-60 max-w-[calc(100vw-2rem)] p-2">
                          {disableMenuFor === p.id ? (
                            /* Turn off: park this account without disconnecting
                               it. A drill-down step in the same panel, not a
                               nested popover -- Back returns to the action list. */
                            <div className="space-y-0.5">
                              <button
                                type="button"
                                onClick={() => setDisableMenuFor(null)}
                                className="-ml-1 mb-1 flex items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                              >
                                <ChevronLeft className="h-3.5 w-3.5" />
                                Back
                              </button>
                              <p className="px-2.5 pb-1.5 pt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                                Stop using this account for a while. Your other accounts carry the
                                work, and it stays connected: nothing is signed out or deleted.
                              </p>
                              {DISABLE_DURATIONS.map((option) => (
                                <button
                                  key={option.label}
                                  onClick={() => {
                                    void handleDisableAccount(p, option.durationMs);
                                    setDisableMenuFor(null);
                                    setActionsMenuFor(null);
                                  }}
                                  className="flex w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-accent"
                                >
                                  {option.label}
                                </button>
                              ))}
                            </div>
                          ) : (
                            <div className="grid grid-cols-2 gap-0.5">
                              {/* MIGRATE: move a legacy env-var credential onto
                                  the secure store (auth-profiles + providers.db)
                                  -- hot, no restart. Only shown for migratable
                                  env rows. */}
                              {p.migratable && (
                                <ProviderAccountActionItem
                                  icon={Key}
                                  tone="primary"
                                  title={migrating === p.id ? "Migrating…" : "Migrate"}
                                  description={
                                    p.envSource === "process"
                                      ? "Comes from a container/system env var. Copies it into the secure store; the env var stays as a fallback."
                                      : "Lives in an env var (legacy). Moves it into the secure store so it's managed here."
                                  }
                                  onClick={() => {
                                    setMigrateAsk(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={migrating === p.id}
                                />
                              )}
                              {/* One click back on -- the ruled re-enable, and
                                  the operator asked for it BOLD: while an
                                  account is off, turning it back on is the one
                                  thing you came here to do. */}
                              {operatorDisabled && !providerSwitchedOff && (
                                <ProviderAccountActionItem
                                  icon={Power}
                                  tone="primary"
                                  title={disablingAccount === p.id ? "Turning back on…" : "Turn back on"}
                                  description={`Start routing to ${providerName} on this account again.`}
                                  onClick={() => {
                                    void handleReEnableAccount(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={disablingAccount === p.id}
                                />
                              )}
                              {/* One click to sign this account back in, the
                                  same weight as the Off tag's way back on. It
                                  opens the sign-in for THIS row, so the
                                  callback knows which account it is meant to
                                  reconnect. */}
                              {!operatorDisabled && signedOutAccounts[p.id] && (
                                <ProviderAccountActionItem
                                  icon={LogIn}
                                  tone="primary"
                                  title="Sign in again"
                                  description="This account's sign-in has expired; reconnect it to use it again."
                                  onClick={() => {
                                    openModal(setupIdForProvider(p), p.id);
                                    setActionsMenuFor(null);
                                  }}
                                />
                              )}
                              {/* Hidden while the account IS off (the tag above
                                  owns that state) and while the whole PROVIDER
                                  is off, because parking one account inside a
                                  switched-off provider changes nothing. */}
                              {!operatorDisabled && !providerSwitchedOff && p.source === "profile" && (
                                <ProviderAccountActionItem
                                  icon={PowerOff}
                                  title="Turn off"
                                  description="Park this account for a while without disconnecting it. Your other accounts carry the work."
                                  onClick={() => setDisableMenuFor(p.id)}
                                  disabled={disablingAccount === p.id}
                                />
                              )}
                              {/* Test STAYS available while an account is off
                                  (operator ruling): the probe is pinned to this
                                  exact profile and still works, so re-checking
                                  a credential is legitimate on a parked
                                  account. It and Clear cooldown share one slot
                                  -- one state wins, same precedence as the tag
                                  above. */}
                              {/* A sign-in held on a computer has no test of Arc's: its computer's read says how it is. */}
                              {machine ? null : !operatorDisabled && !signedOutAccounts[p.id] && cooldowns[p.id] ? (
                                <ProviderAccountActionItem
                                  icon={Snowflake}
                                  title={clearingCooldown === p.id ? "Clearing…" : "Clear cooldown"}
                                  description={cooldownSentence(cooldowns[p.id].reason, cooldowns[p.id].until, nowMs)}
                                  onClick={() => {
                                    void handleClearCooldown(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={clearingCooldown === p.id}
                                />
                              ) : (
                                <ProviderAccountActionItem
                                  icon={test.status === "ok" ? Check : test.status === "fail" ? X : Zap}
                                  title={test.status === "testing" ? "Testing…" : "Test"}
                                  description={
                                    test.status === "ok"
                                      ? "Last check passed. Run it again any time."
                                      : test.status === "fail"
                                        ? "Last check failed. Try again."
                                        : "Check this account works right now."
                                  }
                                  onClick={() => {
                                    void handleTest(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={test.status === "testing"}
                                />
                              )}
                              {/* Refresh / Re-auth -- only for OAuth providers */}
                              {p.type === "oauth" && (
                                <ProviderAccountActionItem
                                  icon={RefreshCw}
                                  title={refreshing === p.id ? "Refreshing…" : "Refresh"}
                                  description="Re-authenticates if the refresh fails."
                                  onClick={() => {
                                    void handleRefresh(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={refreshing === p.id}
                                />
                              )}
                              {/* Remove (two-step): the first click sets the
                                  confirm state and keeps the panel open so the
                                  second click lands on the same row; it also
                                  auto-reverts after 3s. An account behind a
                                  router comes and goes with the router's own
                                  list: it is removed there (or its prefix taken
                                  off), never here on its own. */}
                              {p.routerAccount ? (
                                <p
                                  className="col-span-2 rounded-lg px-2.5 py-2 text-center text-xs text-muted-foreground"
                                  title="This account comes from the router. Remove it in CLIProxyAPI, or take off its prefix there."
                                  data-router-remove-hint={p.id}
                                >
                                  Removed in CLIProxyAPI
                                </p>
                              ) : (
                                <ProviderAccountActionItem
                                  icon={Trash2}
                                  tone="destructive"
                                  title={
                                    removing === p.id
                                      ? "Removing…"
                                      : confirmRemove === p.id
                                        ? "Confirm remove"
                                        : "Remove"
                                  }
                                  description={
                                    confirmRemove === p.id
                                      ? "This disconnects the account for good."
                                      : "Disconnect this account. You can reconnect it later."
                                  }
                                  onClick={() => {
                                    const wasConfirming = confirmRemove === p.id;
                                    handleRemoveClick(p.id);
                                    if (wasConfirming) setActionsMenuFor(null);
                                  }}
                                  disabled={removing === p.id}
                                />
                              )}
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                    </div>
      </div>
    );

    // In a group the line is the group's, said once on its header. An account shows its own only where it differs from
    // the group (how, in one sentence), or when it is opened: from the group's line, or by a link that names it.
    const groupLine = group ? groupLines.get(group.id) : undefined;
    const memberIndex = group ? group.members.indexOf(p.id) : -1;
    const ownDifference = groupLine?.differences[memberIndex];
    const showOwnUsedFor =
      !group || ownDifference !== undefined || panelOpen[p.id] === true || groupPanelOpen[group.id] === true;

    const status = machine ? (
      <MachineSignInIdentity row={machine} plan={machine.plan ?? machineUsage?.plan} computer={machineComputer} />
    ) : undefined;

    const footer = (
      <>
        {machine ? (
          <MachineSignInFooter
            profileId={p.id}
            accountName={accountName(p)}
            status={machine.status}
            computer={machineComputer}
            windows={machineUsage?.windows ?? []}
            onlyHarness={answer?.onlyHarness}
          />
        ) : null}
        {p.needsAddress && p.source === "profile" ? (
          <Notice tone="warning" compact className="my-1" data-needs-address-notice={p.id}>
            <NoticeText>Needs its router address: nothing can reach this router until it has one.</NoticeText>
            <NoticeText>
              <button
                type="button"
                onClick={() => openAddress(p)}
                className="inline-flex h-7 items-center rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                Set address
              </button>
            </NoticeText>
          </Notice>
        ) : null}
        {stepOffered ? (
          <Notice tone="warning" compact className="my-1" data-step-offered={p.id}>
            <NoticeText>Not finished: anything it can bill for stays off until you choose what it is used for.</NoticeText>
            <NoticeText>
              <button
                type="button"
                onClick={() => openStep(p)}
                className="inline-flex h-7 items-center rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                Choose what it is used for
              </button>
            </NoticeText>
          </Notice>
        ) : null}
        {answer && answer.rows.length > 0 && showOwnUsedFor ? (
          <AccountUsedForPanel
            answer={answer}
            accountName={accountName(p)}
            biller={providerName}
            nameOf={nameOfAccount}
            open={
              group
                ? (panelOpen[p.id] ?? groupPanelOpen[group.id] ?? false)
                : (panelOpen[p.id] ?? false)
            }
            onOpenChange={(open) => setPanelOpen((prev) => ({ ...prev, [p.id]: open }))}
            onSwitch={(kind, place) => switchUse(p, kind, place)}
            closedSummary={ownDifference}
          />
        ) : null}
        {p.agentUse ? (
          /* Beside Used for: that decides which jobs the account does, this whether agents may use it. */
          <AccountAgentUse
            profileId={p.id}
            accountName={accountName(p)}
            agentUse={p.agentUse}
            busy={settingAgentUse === p.id}
            onChange={(allowed) => void handleSetAgentUse(p, allowed)}
          />
        ) : null}
        {p.ownerBilling && p.source === "profile" ? (
          <AccountOwnerBilling
            profileId={p.id}
            accountName={accountName(p)}
            ownerBilling={p.ownerBilling}
            models={modelsByProvider[p.provider]}
            keyless={p.keyless}
            busy={settingOwnerBilling === p.id}
            busyModel={settingOwnerBillingModel}
            onSetConnection={(mode) => void handleSetOwnerBilling(p, mode)}
            onSetModel={(modelId, mode) => void handleSetModelOwnerBilling(p, modelId, mode)}
            onClearModelOverrides={() => void handleClearModelOwnerBilling(p)}
          />
        ) : null}
                  {/* Refresh message row -- animates into view. A failure
                      stays until dismissed, so its reason can be read. */}
                  {refreshMsg[p.id] && (
                    <div
                      role={refreshMsg[p.id].ok ? "status" : "alert"}
                      className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border"
                    >
                      {refreshMsg[p.id].ok ? (
                        <Check className="w-3 h-3 text-green-500 shrink-0" />
                      ) : (
                        <X className="w-3 h-3 text-destructive shrink-0" />
                      )}
                      <span className={`min-w-0 flex-1 text-[11px] ${refreshMsg[p.id].ok ? "truncate text-green-600" : "text-destructive"}`}>
                        {refreshMsg[p.id].text}
                      </span>
                      {!refreshMsg[p.id].ok && (
                        <button
                          type="button"
                          onClick={() => dismissRefreshMsg(p.id)}
                          className="shrink-0 rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                  )}

                  {/* The last sign-in attempt from this card that failed or
                      never finished, from the runtime's durable record: what
                      the operator would have read in the sign-in window if it
                      had still been open when the answer came. */}
                  {p.lastSignIn && dismissedSignIns[p.id] !== p.lastSignIn.at && (
                    <div role="status" className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border">
                      <X className="w-3 h-3 text-destructive shrink-0" />
                      <span className="min-w-0 flex-1 text-[11px] text-destructive">
                        {describeLastSignIn(p.lastSignIn)}
                      </span>
                      <button
                        type="button"
                        onClick={() => { if (p.lastSignIn) dismissLastSignIn(p.id, p.lastSignIn.at); }}
                        className="shrink-0 rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  {/* Test result row -- animates into view */}
                  <div
                    className="grid transition-[grid-template-rows] duration-150 ease-out"
                    style={{ gridTemplateRows: test.status === "testing" || test.status === "ok" || test.status === "fail" ? "1fr" : "0fr" }}
                  >
                    <div className="overflow-hidden">
                      <div className="flex items-center gap-2 px-3 py-2 border-t border-border">
                        {test.status === "testing" && (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
                            <span className={`${TEST_RESULT_LINE_CLASSES} text-muted-foreground`}>
                              Testing this account…
                            </span>
                          </div>
                        )}
                        {test.status === "ok" && (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <Check className="h-3 w-3 shrink-0 text-green-500" />
                            {/* Which test ran, what it found and how long it took, in the provider's own terms. */}
                            <span className={`${TEST_RESULT_LINE_CLASSES} text-green-600`} title={test.line}>
                              {test.line}
                            </span>
                          </div>
                        )}
                        {test.status === "fail" && (() => {
                          /* This used to be three lines of small red: the
                             title (already said by the tag on the row above),
                             the message, and the raw provider error string.
                             Stacked, in one colour, at 10-11px, they read as a
                             wall rather than as one fact -- "a bit hard to
                             read, and it seems quite messy". Three separate
                             faults, so three separate fixes: say the title
                             once, put the human sentence in body text, and
                             fold the machine string away. */
                          const issue = test.issue;
                          const title = issue?.title ?? test.title ?? "The test failed";
                          const message = issue?.message ?? test.error ?? "";
                          /* Suppress the title only when the row above is
                             ACTUALLY carrying it -- same account, same words,
                             tag not itself suppressed. Anything less pinned
                             and a lone failure loses its name. */
                          const titleSaidAbove =
                            !!accountIssue && !cooldownSaysIt && accountIssue.title === title;
                          /* ...and only when a message survives to carry the
                             line. A failure that shows nothing is worse than
                             one that repeats itself. */
                          const lead = titleSaidAbove && message ? null : title;
                          const detail = issue?.detail;
                          const detailOpen = testDetailOpen[p.id] === true;
                          return (
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <X className="h-3 w-3 shrink-0 text-destructive" />
                                {/* Body text, muted, at the size the rest of
                                    the card uses. The cross has already said
                                    this failed; a second colour cannot say it
                                    louder, and small red text was the part
                                    that would not read. */}
                                <span
                                  className={`${TEST_RESULT_LINE_CLASSES} text-muted-foreground`}
                                  title={message ? `${title}. ${message}` : title}
                                >
                                  {lead && (
                                    <span className="font-medium text-foreground">
                                      {lead}
                                      {message ? " " : ""}
                                    </span>
                                  )}
                                  {message}
                                </span>
                                {detail && (
                                  /* An expander rather than a tooltip: a
                                     hover-only string does not exist on touch,
                                     and this is the text an operator copies
                                     into a support thread. Closed by default,
                                     so it costs nothing until asked for. */
                                  <button
                                    type="button"
                                    aria-expanded={detailOpen}
                                    onClick={() =>
                                      setTestDetailOpen((prev) => ({ ...prev, [p.id]: !detailOpen }))
                                    }
                                    className="shrink-0 rounded px-1 text-[11px] font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
                                  >
                                    {detailOpen ? "Hide details" : "Details"}
                                  </button>
                                )}
                              </div>
                              {test.method && (
                                /* Which test ran, so a failure says what was tried as well as what went wrong. */
                                <div className="ml-[1.125rem] text-xs text-muted-foreground" data-account-test-method>
                                  {test.method}
                                </div>
                              )}
                              {detail && detailOpen && (
                                <div className="ml-[1.125rem] break-words rounded bg-muted/60 px-1.5 py-1 font-mono text-[11px] leading-snug text-muted-foreground">
                                  {detail}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                  </div>

      </>
    );
    return { header, controls, status, footer };
  };

  const rowParts = new Map(orderedProviders.map((row, index) => [row.id, accountRowParts(row, index)]));
  const rowTitles = new Map<string, ReactNode>(
    orderedProviders.map((row): [string, ReactNode] => [
      row.id,
      <AccountRowName
        key={row.id}
        name={accountName(row)}
        customName={row.customName}
        defaultName={accountName({ ...row, customName: undefined })}
        editing={renamingId === row.id}
        onEditingChange={(next) => setRenamingId(next ? row.id : null)}
        onRename={row.source === "profile" ? (name) => handleRenameAccount(row.id, name) : undefined}
      />,
    ]),
  );

  return (
    // No card wrapper: this section IS the Accounts page body, so a card here
    // was a container inside the page container. `embedded` now only marks the
    // in-modal use, which already sits on its own surface.
    <div className="space-y-4">
      {/* The top line: what can add to a bill, and any kind nothing is used
          for automatically (routing experience, section 05). */}
      {!loading && providers.length > 0 ? (
        <ProvidersBillLine
          accounts={billLineAccounts}
          quietKinds={quietKinds}
          onShow={showAccount}
          complete={usedForComplete}
        />
      ) : null}

      {/* Current providers list */}
      {loading ? (
        // The lists' own loader: the space is held and the skeleton joins after
        // 300 ms, so a fast load never flashes one.
        <RoutingList rows={[]} line={false} loading onChange={() => {}} />
      ) : providers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-gradient-to-b from-muted/40 to-transparent px-6 py-10 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 ring-1 ring-primary/15">
            <Zap className="h-7 w-7 text-primary" />
          </div>
          <h3 className="text-sm font-semibold text-foreground">Connect your first provider</h3>
          <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
            Agents need a model provider to think. Subscriptions cost 5-10x less than
            API keys, so start with one of these:
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            {QUICK_ADD_PROVIDERS.map((q) => (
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
        </div>
      ) : (
        <div className="space-y-3">
          <RoutingList
            rows={accountRows.map((row) => ({ ...row, title: rowTitles.get(row.id) }))}
            line={false}
            plainWhenAlone
            label="Accounts"
            automaticHeading={embedded ? "Accounts" : undefined}
            automaticHint="Tried in this order when more than one can serve."
            onChange={(_next, move) => void handleListMove(move)}
            disabled={movingAccount}
            renderHeader={(row) => rowParts.get(row.id)?.header}
            renderControls={(row) => rowParts.get(row.id)?.controls}
            renderStatus={(row) => rowParts.get(row.id)?.status}
            renderFooter={(row) => rowParts.get(row.id)?.footer}
            onOpen={(row) => {
              const info = providerById.get(row.id);
              if (info) setDetailProvider(info);
            }}
          />
        </div>
      )}

      {/* Embedded (the first-run and update gates) has no page header to carry
          the top-right "Add an account" action, so it keeps its own button here;
          the real Settings page gets it from the title row instead. */}
      {embedded && providers.length > 0 && (
        <button
          onClick={() => openModal()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          Add an account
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
        }}
        onConnected={handleConnected}
        onAdded={announceAdded}
        nameOf={nameOfAccount}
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
      {/* A disconnect that would leave things naming the provider asks once, with the counts. */}
      <DisconnectReferencesDialog
        name={referencesAsk?.name ?? ""}
        left={referencesAsk?.left ?? null}
        onCancel={() => setReferencesAsk(null)}
        onConfirm={(left) => {
          const target = referencesAsk;
          setReferencesAsk(null);
          if (target) {
            removeAccount(target.profileId, {
              acknowledgeReferences: left.fingerprint,
              ...(target.removeDerivedCount !== undefined ? { removeDerivedCount: target.removeDerivedCount } : {}),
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
              ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
            });
          }
        }}
      />
      {/* Removing a router's own account names the accounts behind it that go with it, and asks once. */}
      <RouterDerivedRemoveDialog
        name={derivedAsk?.name ?? ""}
        ask={derivedAsk?.ask ?? null}
        nameOf={nameOfAccount}
        onCancel={() => setDerivedAsk(null)}
        onConfirm={(ask) => {
          const target = derivedAsk;
          setDerivedAsk(null);
          if (target) {
            removeAccount(target.profileId, {
              removeDerivedCount: ask.derivedCount,
              ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
            });
          }
        }}
      />

      {/* Full provider-detail modal -- opened by clicking a provider row. */}
      {detailProvider && (
        <ProviderDetailModal
          open={!!detailProvider}
          onOpenChange={(o) => { if (!o) setDetailProvider(null); }}
          providerId={detailProvider.provider}
          profileId={detailProvider.id}
          title={providerDisplayName(detailProvider.provider)}
          defaultName={accountName({ ...detailProvider, customName: undefined })}
          account={detailProvider.account ?? null}
          customName={detailProvider.customName}
          catalogueAccount={detailProvider.catalogueAccount}
          catalogueLinks={detailProvider.catalogueLinks}
          accountKind={detailProvider.accountKind}
          uses={usedFor[detailProvider.id]?.rows}
          onlyHarness={usedFor[detailProvider.id]?.onlyHarness}
          agentUse={providers.find((row) => row.id === detailProvider.id)?.agentUse}
          onSetAgentUse={(allowed) => void handleSetAgentUse(detailProvider, allowed)}
          settingAgentUse={settingAgentUse === detailProvider.id}
          ownerBilling={
            detailProvider.source === "profile"
              ? providers.find((row) => row.id === detailProvider.id)?.ownerBilling
              : undefined
          }
          providerModels={modelsByProvider[detailProvider.provider]}
          onSetOwnerBilling={
            detailProvider.source === "profile"
              ? (mode) => void handleSetOwnerBilling(detailProvider, mode)
              : undefined
          }
          onSetModelOwnerBilling={
            detailProvider.source === "profile"
              ? (modelId, mode) => void handleSetModelOwnerBilling(detailProvider, modelId, mode)
              : undefined
          }
          onClearModelOwnerBilling={
            detailProvider.source === "profile"
              ? () => void handleClearModelOwnerBilling(detailProvider)
              : undefined
          }
          settingOwnerBilling={settingOwnerBilling === detailProvider.id}
          settingOwnerBillingModel={settingOwnerBillingModel}
          routerBilling={(() => {
            const derived = routerDerivedOf(detailProvider);
            if (derived.length === 0) return undefined;
            const plan = routerBillingPlan(
              derived.map((row) => ({
                profileId: row.id,
                name: accountName(row),
                routerAccount: row.routerAccount,
                ...(row.ownerBilling ? { ownerBilling: row.ownerBilling } : {}),
              })),
            );
            return (
              <RouterBillingSuggestion
                plan={plan}
                onApply={() => applyRouterBilling(detailProvider.id, plan)}
              />
            );
          })()}
          onPlan={detailProvider.source === "profile" ? detailProvider.accountPlan === true : undefined}
          showRouterPanelControls={
            detailProvider.routerType === "cliproxy" ||
            isCliProxyRouterProviderId(detailProvider.canonicalProvider ?? detailProvider.provider)
          }
          routerType={detailProvider.routerType}
          address={
            detailProvider.needsAddress || detailProvider.baseUrl
              ? {
                  value: detailProvider.baseUrl,
                  ...(detailProvider.source === "profile" ? { onChange: () => openAddress(detailProvider) } : {}),
                }
              : undefined
          }
          onRename={
            detailProvider.source === "profile"
              ? (name) => handleRenameAccount(detailProvider.id, name)
              : undefined
          }
          credential={{
            authType: detailProvider.keyless ? "No key (a keyless endpoint)" : credTypeBadge(detailProvider),
            keyPreview: detailProvider.preview,
            source:
              detailProvider.source === "env"
                ? "Environment / config"
                : detailProvider.source === "profile"
                  ? "Saved profile"
                  : undefined,
          }}
        />
      )}
    </div>
  );
}
