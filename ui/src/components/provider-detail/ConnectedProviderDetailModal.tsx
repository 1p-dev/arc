import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { meaningIndexUsesProvider } from "@/components/routing-list/copy";
import { clearedWithPlanAnswer } from "@/components/settings/used-for/usedForWords";
import type { ConfirmPlan } from "./PlanUsesPanel";
import { useUsedForSaveQueue } from "./usedForSaveQueue";
import { DisconnectConfigEntriesDialog } from "@/components/settings/DisconnectConfigEntriesDialog";
import { DisconnectReferencesDialog } from "@/components/settings/DisconnectReferencesDialog";
import { PlayerOnePlanRemoveDialog } from "@/components/settings/PlayerOnePlanRemoveDialog";
import {
  configCleanupNoticeOf,
  configEntriesConfirmOf,
  type DisconnectConfigEntriesAsk,
} from "@/gateway/disconnectConfigEntries";
import { PoolMembershipDialog, type PoolMembershipAsk } from "@/components/settings/pools/PoolMembershipDialog";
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
import { listAccountPools, poolDisconnectConfirmOf, type AccountPoolRef } from "@/gateway/accountPools";
import {
  accountDependentsLeftOf,
  referencesLeftOf,
  type AccountDependentsLeft,
  type ReferencesLeft,
} from "@/gateway/disconnectReferences";
import { playerOnePlanRemoveAskOf, type PlayerOnePlanRemoveAsk } from "@/gateway/playerOnePlanRemove";
import { useGateway } from "@/gateway/hooks";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import type { ProviderAccount } from "@/gateway/jobsApi";
import {
  clearAccountCooldown,
  invalidateProviderUsage,
  providerUsageIndicatesSignedOut,
  type CooldownRouterHold,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
  type ProviderUsageSnapshot,
} from "@/gateway/providerUsage";
import {
  confirmUsedFor,
  readUsedFor,
  setUsedForPlace,
  UsedForBillingChangedError,
  usedForBillingRefusedMessage,
  type AccountPlace,
  type UsedForAnswer,
  type UsedForRow,
  type UsedForShownBilling,
} from "@/gateway/accountUsedFor";
import { pauseAccountInRouter, setAccountUse } from "@/gateway/accountUseApi";
import { accountTestFailureTitle, accountTestPassLine, testAccount } from "@/gateway/accountTest";
import { setConnectionOwnerBilling, setModelOwnerBilling } from "@/gateway/ownerBillingApi";
import { switchOnBillLine, type SwitchOnBilling } from "@/lib/billingPhrase";
import type { AccountKind } from "@/lib/accountKind";
import { disambiguateAccountNames } from "@/lib/accountNameDisambiguate";
import { parseVirtualVia, type VirtualAccountVia } from "@/lib/accountPoolDisplay";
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
import type { AgentUseView } from "@/lib/agentUse";
import { onlyHarnessLabel } from "@/lib/machineSignIn";
import type { OwnerBillingMode, OwnerBillingView } from "@/lib/ownerBilling";
import { accountCooldownDescription } from "@/lib/cooldown-copy";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { formatTimeUntil } from "@/lib/duration";
import { planUnanswered, savedPlanOf } from "@/lib/planQuestion";
import { providerDisplayName } from "@/lib/provider-display";
import {
  extensionStatusFromWire,
  parseAccountNotes,
  parseProviderUiMeta,
  type ProviderAccountNotes,
  type ProviderExtensionStatus,
  type ProviderUiMeta,
} from "@/lib/providerConnectCards";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import type { ProviderPageLinks } from "@/lib/provider-links";
import { signInNoAnswerMessage } from "@/lib/signInErrors";
import {
  getRouterPanelStatus,
  isCliProxyRouterProviderId,
  isRouterManagementLink,
  ROUTER_INSTANCE_ID_RE,
  routerPanelLaunchPath,
  syncRouterPanel,
} from "@/gateway/routerPanelApi";
import { isPlayerOneTrialProvider } from "@/components/add-account/playerOnePlans";
import type { AccountDetailActions, AccountDetailRefreshState, AccountDetailTestState } from "./AccountActionBar";
import { AccountStatusBadge } from "./account-status-badge";

interface StatusAccountRow {
  provider: string;
  profileId: string;
  type?: string;
  source?: string;
  customName?: string;
  account?: ProviderAccount;
  accountKind?: AccountKind;
  accountPlan?: boolean;
  accountPlanDeclined?: boolean;
  placeStepOpen?: boolean;
  catalogueAccount?: ProviderAccountNotes;
  catalogueLinks?: ProviderPageLinks;
  disabled?: { until: number | null; setAt: number; note?: string };
  providerSwitchedOff?: boolean;
  switchOnCanBill?: SwitchOnBilling;
  switchOnEndsTrial?: boolean;
  needsAddress?: boolean;
  baseUrl?: string;
  routerType?: "cliproxy";
  via?: VirtualAccountVia;
  routerDown?: boolean;
  routerManagementHeldUntil?: number;
  disabledInRouter?: boolean;
  routerSignInFailed?: boolean;
  routerPaused?: boolean;
  suspendedByProvider?: { appealUrl?: string };
  notServing?: boolean;
  uses?: AccountUsesView;
  training?: AccountTrainingInfo;
  agentUse?: AgentUseView;
  ownerBilling?: OwnerBillingView;
  machineSignIn?: { nodeId: string; status: string; computer?: string; email?: string };
  extensionStatus?: ProviderExtensionStatus;
  missingExtensionHint?: string;
  extensionRetired?: boolean;
  keyNeverUsed?: boolean;
  providerDisplay?: ProviderUiMeta;
}

type ConnectionDisconnectAsk = {
  name: string;
  syncedCount: number;
  acknowledgeDependents?: string;
  acknowledgeReferences?: string;
};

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

function formatRemainingShort(until: number, now: number): string {
  return formatTimeUntil(until, now) || "<1m";
}

function activeDisable(row: StatusAccountRow | null): { until: number | null; note?: string } | null {
  const d = row?.disabled;
  if (!d) return null;
  if (d.until !== null && d.until <= Date.now()) return null;
  return d;
}

/**
 * Unified account modal controller for callers outside `ProvidersSection`
 * (currently the header's `ProviderStatusDetails`): fetches the account's live
 * `onboard.status` record and `providers.usedFor` rows when opened so every
 * entry point opens the exact same account window with full controls.
 */
export function ConnectedProviderDetailModal({
  open,
  onOpenChange,
  providerId,
  profileId,
  title,
  account,
  planTier,
  fallbackUses,
  cooldown,
  healthIssue,
  usageSnapshot,
  nowMs,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providerId: string;
  profileId: string;
  title: string;
  account?: ProviderAccount | null;
  planTier?: string;
  fallbackUses?: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase">>;
  cooldown?: ProviderAccountCooldown | null;
  healthIssue?: ProviderAccountIssue | null;
  usageSnapshot?: ProviderUsageSnapshot | null;
  nowMs?: number;
  onChanged?: () => void;
}) {
  const gw = useGateway();
  const [row, setRow] = useState<StatusAccountRow | null>(null);
  const [derivedProfileIds, setDerivedProfileIds] = useState<string[]>([]);
  const [machineRows, setMachineRows] = useState<Array<{ provider: string; email?: string; computerName?: string }>>([]);
  const [accountNames, setAccountNames] = useState<Record<string, string>>({});
  const [usedForAnswer, setUsedForAnswer] = useState<UsedForAnswer | null>(null);
  const [embeddingLists, setEmbeddingLists] = useState<PurposeLists | undefined>(undefined);
  const needsEmbeddingLists = Boolean(
    open && usedForAnswer?.rows.some((entry) => entry.kind === "embedding" && entry.routable && entry.modelsOff),
  );
  useEffect(() => {
    if (!needsEmbeddingLists || !gw?.request) {
      setEmbeddingLists(undefined);
      return;
    }
    let live = true;
    void gw.request("models.purposes", {}).then(
      (res) =>
        live &&
        setEmbeddingLists(res?.ok ? (res.payload as ModelPurposes | undefined)?.purposes?.embedding?.lists : undefined),
      () => live && setEmbeddingLists(undefined),
    );
    return () => {
      live = false;
    };
  }, [needsEmbeddingLists, gw, profileId]);
  const { busy: usedForQueueBusy, completedWrites: usedForCompletedWrites } = useUsedForSaveQueue(profileId);
  const openRef = useRef(open);
  const prevProfileIdRef = useRef(profileId);
  const wasUsedForQueueBusyRef = useRef(false);
  const lastSeenUsedForWritesRef = useRef(usedForCompletedWrites);
  const handledUsedForEmptyBySelfRef = useRef(false);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  useEffect(() => {
    if (prevProfileIdRef.current !== profileId) {
      prevProfileIdRef.current = profileId;
      wasUsedForQueueBusyRef.current = usedForQueueBusy;
      lastSeenUsedForWritesRef.current = usedForCompletedWrites;
      handledUsedForEmptyBySelfRef.current = false;
      return;
    }
    const wasBusy = wasUsedForQueueBusyRef.current;
    wasUsedForQueueBusyRef.current = usedForQueueBusy;
    if (!open || !wasBusy || usedForQueueBusy) return;
    const ranWrite = usedForCompletedWrites > lastSeenUsedForWritesRef.current;
    lastSeenUsedForWritesRef.current = usedForCompletedWrites;
    if (handledUsedForEmptyBySelfRef.current) {
      handledUsedForEmptyBySelfRef.current = false;
      return;
    }
    if (!ranWrite || !profileId || !gw?.request) return;
    void readUsedFor(gw, profileId)
      .then((fresh) => setUsedForAnswer(fresh))
      .catch(() => setUsedForAnswer(null));
  }, [open, usedForQueueBusy, usedForCompletedWrites, profileId, gw]);
  const [routerManagementHref, setRouterManagementHref] = useState<string | undefined>(undefined);
  const [testState, setTestState] = useState<AccountDetailTestState>({ status: "idle" });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<AccountDetailRefreshState | undefined>(undefined);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const [routerHold, setRouterHold] = useState<CooldownRouterHold | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [switchingProvider, setSwitchingProvider] = useState(false);
  const [settingAccountUseKind, setSettingAccountUseKind] = useState<AccountUseSwitch | null>(null);
  const [pausingRouter, setPausingRouter] = useState(false);
  const [settingAgentUse, setSettingAgentUse] = useState(false);
  const [settingOwnerBilling, setSettingOwnerBilling] = useState(false);
  const [settingOwnerBillingModel, setSettingOwnerBillingModel] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [membershipAsk, setMembershipAsk] = useState<PoolMembershipAsk | null>(null);
  const [membershipNote, setMembershipNote] = useState<string | null>(null);
  // What depends on the account answers before any other ask: chats only ask once and "Remove" carries the
  // fingerprint through every later ask; anything else refuses and the window only closes.
  const [dependentsAsk, setDependentsAsk] = useState<{
    name: string;
    left: AccountDependentsLeft;
    removeDerivedCount?: number;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);
  const [referencesAsk, setReferencesAsk] = useState<{
    name: string;
    left: ReferencesLeft;
    acknowledgeDependents?: string;
    removeDerivedCount?: number;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);
  const [planAsk, setPlanAsk] = useState<{
    name: string;
    ask: PlayerOnePlanRemoveAsk;
    acknowledgeDependents?: string;
    acknowledgeReferences?: string;
    confirmPoolIds?: string[];
    confirmConfigEntries?: string[];
  } | null>(null);
  const [configEntriesAsk, setConfigEntriesAsk] = useState<{
    name: string;
    ask: DisconnectConfigEntriesAsk;
    acknowledgeDependents?: string;
    acknowledgeReferences?: string;
    confirmPlayerOnePlanRemove?: boolean;
    confirmPoolIds?: string[];
    removeDerivedCount?: number;
  } | null>(null);
  const [disconnectAsk, setDisconnectAsk] = useState<
    (ConnectionDisconnectAsk & { confirmPoolIds?: string[]; confirmConfigEntries?: string[] }) | null
  >(null);
  const [addOpening, setAddOpening] = useState<AddAccountOpening | null>(null);

  const loadAccount = useCallback(async () => {
    if (!open || !profileId || !gw?.request) return;
    try {
      const [statusRes, usedRes] = await Promise.all([
        gw.request("onboard.status", {}).catch(() => null),
        readUsedFor(gw, profileId).catch(() => null),
      ]);
      setUsedForAnswer(usedRes);
      if (statusRes?.ok && statusRes.payload) {
        const payload = statusRes.payload as {
          providers?: Array<{
            provider: string;
            profileId?: string;
            type?: string;
            source?: string;
            customName?: string;
            account?: ProviderAccount;
            accountKind?: AccountKind;
            accountPlan?: boolean;
            accountPlanDeclined?: boolean;
            placeStepOpen?: boolean;
            catalogueAccount?: unknown;
            catalogueLinks?: ProviderPageLinks;
            disabled?: { until: number | null; setAt: number; note?: string };
            providerSwitchedOff?: boolean;
            switchOnCanBill?: SwitchOnBilling;
            switchOnEndsTrial?: boolean;
            needsAddress?: boolean;
            baseUrl?: string;
            routerType?: "cliproxy";
            via?: unknown;
            routerDown?: boolean;
            routerManagementHeldUntil?: number;
            disabledInRouter?: boolean;
            routerSignInFailed?: boolean;
            routerPaused?: boolean;
            suspendedByProvider?: { appealUrl?: string };
            notServing?: boolean;
            uses?: unknown;
            training?: unknown;
            agentUse?: AgentUseView;
            ownerBilling?: OwnerBillingView;
            machineSignIn?: { nodeId: string; status: string; computer?: string; email?: string };
            extensionStatus?: unknown;
            missingExtensionHint?: unknown;
            extensionRetired?: unknown;
            keyNeverUsed?: unknown;
            providerDisplay?: unknown;
          }>;
        };
        const namedEntries: Array<{ id: string; name: string; serviceLabel: string }> = [];
        const collectedMachines: Array<{ provider: string; email?: string; computerName?: string }> = [];
        const collectedDerived: string[] = [];
        for (const entry of payload.providers ?? []) {
          const id = (entry as { id?: string }).id ?? entry.profileId ?? `${entry.provider}:default`;
          const parsedVia = parseVirtualVia(entry.via);
          if (parsedVia?.connectionProfileId === profileId) {
            collectedDerived.push(id);
          }
          const extensionStatus = extensionStatusFromWire(entry.extensionStatus);
          const missingExtensionHint =
            typeof entry.missingExtensionHint === "string" && entry.missingExtensionHint.trim()
              ? entry.missingExtensionHint.trim()
              : undefined;
          const extensionRetired = entry.extensionRetired === true;
          const providerDisplay = parseProviderUiMeta(entry.providerDisplay);
          const providerLabel = providerDisplay?.displayName ?? providerDisplayName(entry.provider);
          const baseName =
            entry.customName?.trim() ||
            entry.account?.email ||
            providerLabel;
          namedEntries.push({ id, name: baseName, serviceLabel: providerLabel });
          if (entry.machineSignIn) {
            collectedMachines.push({
              provider: entry.provider,
              email: entry.machineSignIn.email ?? entry.account?.email,
              computerName: entry.machineSignIn.computer,
            });
          }
          if (id === profileId) {
            const parsedUses = parseAccountUses(entry.uses, entry.agentUse);
            const parsedTraining = parseAccountTraining(entry.training);
            setRow({
              ...entry,
              profileId: id,
              catalogueAccount: parseAccountNotes(entry.catalogueAccount),
              ...(parsedUses ? { uses: parsedUses } : { uses: undefined }),
              ...(parsedTraining ? { training: parsedTraining } : { training: undefined }),
              ...(parsedVia ? { via: parsedVia } : { via: undefined }),
              ...(extensionStatus ? { extensionStatus } : { extensionStatus: undefined }),
              ...(missingExtensionHint ? { missingExtensionHint } : { missingExtensionHint: undefined }),
              ...(extensionRetired ? { extensionRetired: true } : { extensionRetired: undefined }),
              keyNeverUsed: entry.keyNeverUsed === true ? true : undefined,
              ...(providerDisplay ? { providerDisplay } : { providerDisplay: undefined }),
            });
          }
        }
        setMachineRows(collectedMachines);
        setDerivedProfileIds(collectedDerived);
        setAccountNames(disambiguateAccountNames(namedEntries));
      }
    } catch {
      // Keep fallback chip data when gateway status cannot be read.
    }
  }, [open, profileId, gw]);

  useEffect(() => {
    if (!open) {
      setTestState({ status: "idle" });
      setRefreshMsg(undefined);
      setRouterHold(null);
      setMembershipAsk(null);
      setMembershipNote(null);
      return;
    }
    void loadAccount();
  }, [open, loadAccount]);

  const effectiveAccount = row?.account ?? account ?? null;
  const effectiveCustomName = row?.customName ?? effectiveAccount?.customName;
  const effectiveVia = row?.via ?? effectiveAccount?.via;
  const extensionNotInstalled =
    (row?.extensionStatus ?? effectiveAccount?.extensionStatus) === "extension_not_installed";
  const missingExtensionHint = row?.missingExtensionHint ?? effectiveAccount?.missingExtensionHint;
  const extensionRetired =
    extensionNotInstalled && (row?.extensionRetired === true || effectiveAccount?.extensionRetired === true);
  const displayTitle =
    row?.providerDisplay?.displayName ?? providerDisplayName(row?.provider ?? providerId) ?? title;
  const displayName = effectiveCustomName || effectiveAccount?.email || displayTitle;
  const operatorDisabled = activeDisable(row);
  const notUsedInArc = isAccountNotUsedInArc(row?.uses);
  const providerSwitchedOff = row?.providerSwitchedOff === true;
  const routerPaused = row?.routerPaused === true;
  const routerSwitchedOff = !operatorDisabled && (routerPaused || row?.disabledInRouter === true);
  const routerNotServing = !operatorDisabled && !routerSwitchedOff && row?.notServing === true;
  const suspendedByProvider =
    !operatorDisabled && (row?.suspendedByProvider || healthIssue?.reason === "suspended")
      ? (row?.suspendedByProvider ?? {})
      : null;
  const routerSignInFailed =
    account != null ? account.routerSignInFailed === true : row?.routerSignInFailed === true;
  const usageSignedOut = Boolean(effectiveVia && usageSnapshot && providerUsageIndicatesSignedOut(usageSnapshot));
  const signedOut =
    !suspendedByProvider &&
    (account != null ? account.routerDown : row?.routerDown) !== true &&
    (healthIssue?.reason === "auth_permanent" || routerSignInFailed || usageSignedOut);
  const isOAuth = row ? row.type === "oauth" : effectiveAccount?.profileSource === "oauth";
  const isProfile = row ? row.source === "profile" : Boolean(profileId);
  const isMachine = Boolean(row?.machineSignIn);
  const isVia = Boolean(effectiveVia);
  const routerInstanceId = effectiveVia?.connectionProfileId?.split(":")[0] ?? (row?.provider ?? providerId);
  const isRouterOwn =
    !isVia && (row?.routerType === "cliproxy" || isCliProxyRouterProviderId(row?.provider ?? providerId));
  const canRouterSync =
    !providerSwitchedOff && (isVia || (isRouterOwn && isProfile && !row?.needsAddress));
  const routerName = effectiveVia?.label ?? displayTitle;

  useEffect(() => {
    let active = true;
    if (!open || !isVia || !gw?.request || !ROUTER_INSTANCE_ID_RE.test(routerInstanceId)) {
      setRouterManagementHref(undefined);
      return undefined;
    }
    void getRouterPanelStatus(gw, routerInstanceId)
      .then((status) => {
        if (!active) return;
        const direct = isRouterManagementLink(status.links?.management, "") ? status.links?.management : undefined;
        setRouterManagementHref(status.ready ? routerPanelLaunchPath(routerInstanceId) : direct);
      })
      .catch(() => {
        if (active) setRouterManagementHref(undefined);
      });
    return () => {
      active = false;
    };
  }, [open, isVia, gw, routerInstanceId]);

  const overlapComputers = matchingMachineComputers({
    provider: row?.provider ?? providerId,
    email: effectiveAccount?.email,
    arcUseDefault: row?.uses?.arc?.default,
    machineRows,
  });
  const machineAppName = usedForAnswer?.onlyHarness ? onlyHarnessLabel(usedForAnswer.onlyHarness) : displayTitle;
  const overlapLine = buildMachineOverlapLine(machineAppName, overlapComputers);
  const machineOnlyLine = isMachine
    ? `Used only by ${machineAppName}${row?.machineSignIn?.computer ? ` on ${row.machineSignIn.computer}` : ""}`
    : undefined;

  const notifyAfterChange = useCallback(() => {
    invalidateProviderUsage();
    onChanged?.();
  }, [onChanged]);

  const handleRename = useCallback(
    async (name: string) => {
      const customName = name.trim();
      const res = await gw.request("providers.setAccountName", { profileId, name: customName || null });
      if (!res.ok) {
        const message = res.error?.message ?? "The connection name could not be saved.";
        toast.error(message);
        throw new Error(message);
      }
      setRow((prev) => (prev ? { ...prev, customName: customName || undefined } : prev));
      toast.success(customName ? `Connection named ${customName}.` : "Connection name removed.");
      notifyAfterChange();
    },
    [gw, profileId, notifyAfterChange],
  );

  const handleTest = useCallback(async () => {
    setTestState({ status: "testing" });
    try {
      const result = await testAccount(gw, { provider: providerId, account: profileId });
      setTestState(
        result.ok
          ? { status: "ok", line: accountTestPassLine(result) }
          : {
              status: "fail",
              method: result.method,
              title: accountTestFailureTitle(result),
              error: result.message,
              issue: result.issue,
            },
      );
      notifyAfterChange();
    } catch (err) {
      setTestState({
        status: "fail",
        title: "The test could not run",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [gw, providerId, profileId, notifyAfterChange]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshMsg(undefined);
    try {
      const res = await gw.request("onboard.oauth.refresh", { provider: providerId, profileId });
      if (res.ok) {
        const payload = res.payload as { expiresAt?: string };
        const expiresAt = payload.expiresAt ? new Date(payload.expiresAt).getTime() : NaN;
        const timeStr = Number.isFinite(expiresAt) ? formatTimeUntil(expiresAt, Date.now()) || "less than a minute" : "8h";
        setRefreshMsg({ text: `Refreshed -- valid for ${timeStr}`, ok: true });
        setTestState({ status: "idle" });
        notifyAfterChange();
        await loadAccount();
      } else {
        const reason = res.error?.message ?? "Arc gave no reason";
        setRefreshMsg({ text: `Refresh failed: ${reason}`, ok: false });
        setAddOpening({
          step: "connect",
          providerId,
          profileId,
          notice: `Refreshing this account failed: ${reason}. Sign in again to reconnect it.`,
        });
      }
    } catch (err) {
      setRefreshMsg({ text: signInNoAnswerMessage("refresh", err), ok: false });
    } finally {
      setRefreshing(false);
    }
  }, [gw, providerId, profileId, notifyAfterChange, loadAccount]);

  const handleSyncRouter = useCallback(async () => {
    setRefreshing(true);
    setRefreshMsg(undefined);
    try {
      const result = await syncRouterPanel(gw, routerInstanceId);
      notifyAfterChange();
      await loadAccount();
      if (result.read === "failed") {
        setRefreshMsg({ text: `Couldn't read ${routerName}'s accounts.`, ok: false });
        return;
      }
      setRefreshMsg({ text: `Refreshed from ${routerName}.`, ok: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setRefreshMsg({ text: `Refresh failed: ${reason}`, ok: false });
    } finally {
      setRefreshing(false);
    }
  }, [gw, routerInstanceId, routerName, notifyAfterChange, loadAccount]);

  const handleClearCooldown = useCallback(
    async (confirm = false) => {
      setClearingCooldown(true);
      try {
        const result = confirm
          ? await clearAccountCooldown(gw, profileId, { confirm: true })
          : await clearAccountCooldown(gw, profileId);
        const activeHold = result?.routerHolds?.find((hold) => hold.routerStillHolding) ?? null;
        setRouterHold(activeHold);
        if (activeHold) {
          toast.info(activeHold.note ?? `${displayTitle}: still held by ${effectiveVia?.label ?? "the router"}`);
        } else {
          toast.success(`${displayTitle} cooldown cleared`);
        }
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't clear cooldown: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setClearingCooldown(false);
      }
    },
    [gw, profileId, displayTitle, effectiveVia?.label, notifyAfterChange],
  );

  const handleTurnOff = useCallback(
    async (durationMs?: number) => {
      setDisabling(true);
      try {
        const res = await gw.request("providers.setAccountDisabled", {
          profileId,
          ...(durationMs === undefined ? {} : { durationMs }),
        });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        const { until } = res.payload as { until: number | null };
        setRow((prev) => (prev ? { ...prev, disabled: { until, setAt: Date.now() } } : prev));
        toast.success(
          until === null
            ? `${displayTitle} is off until you turn it back on.`
            : `${displayTitle} is off until ${formatAvailabilityUntil(until)}.`,
        );
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't turn off ${displayTitle}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setDisabling(false);
      }
    },
    [gw, profileId, displayTitle, notifyAfterChange],
  );

  const handleTurnBackOn = useCallback(async () => {
    setDisabling(true);
    try {
      const res = await gw.request("providers.clearAccountDisabled", { profileId });
      if (!res.ok) throw new Error(res.error?.message ?? "request failed");
      setRow((prev) => (prev ? { ...prev, disabled: undefined } : prev));
      toast.success(`${displayTitle} is back on.`);
      notifyAfterChange();
    } catch (err) {
      toast.error(`Couldn't turn ${displayTitle} back on: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDisabling(false);
    }
  }, [gw, profileId, displayTitle, notifyAfterChange]);

  const handleTurnProviderOn = useCallback(async () => {
    setSwitchingProvider(true);
    try {
      const res = await gw.request("providers.setEnabled", { id: providerId, enabled: true });
      if (!res.ok) throw new Error(res.error?.message ?? "request failed");
      setRow((prev) => (prev ? { ...prev, providerSwitchedOff: false } : prev));
      toast.success(`${displayTitle} is back on.`);
      notifyAfterChange();
    } catch (err) {
      toast.error(`Couldn't switch ${displayTitle}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSwitchingProvider(false);
    }
  }, [gw, providerId, displayTitle, notifyAfterChange]);

  const handleSwitchUsedFor = useCallback(
    async (kind: RoutingKind, place: AccountPlace, shown?: UsedForShownBilling) => {
      let billingRefusal: UsedForBillingChangedError | null = null;
      try {
        const { clearedAllowed } = await setUsedForPlace(gw, {
          profileId,
          kind,
          place,
          ...(shown ? { shown } : {}),
        });
        if (clearedAllowed.length > 0) {
          const count = clearedAllowed.length === 1 ? "1 model" : `${clearedAllowed.length} models`;
          toast.success(
            `${count} allowed one by one for ${ROUTING_KIND_LABELS[kind]} on ${displayTitle} switched off with it.`,
          );
        }
      } catch (err) {
        if (err instanceof UsedForBillingChangedError) {
          billingRefusal = err;
        } else {
          toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const fresh = await readUsedFor(gw, profileId).catch(() => null);
      if (openRef.current) {
        handledUsedForEmptyBySelfRef.current = true;
      }
      setUsedForAnswer(fresh);
      if (billingRefusal) {
        toast.error(usedForBillingRefusedMessage(ROUTING_KIND_LABELS[kind], displayName, shown));
      }
      notifyAfterChange();
    },
    [gw, profileId, displayTitle, displayName, notifyAfterChange],
  );

  const handleConfirmPlan = useCallback<ConfirmPlan>(
    async (places, plan) => {
      const { clearedAllowed } = await confirmUsedFor(gw, profileId, places, plan);
      const cleared = clearedWithPlanAnswer(clearedAllowed, displayTitle);
      if (cleared) toast.success(cleared);
      // The account's kind follows from the answer too, so the whole account is read again.
      await loadAccount();
      notifyAfterChange();
    },
    [gw, profileId, displayTitle, loadAccount, notifyAfterChange],
  );

  const handleSetAccountUse = useCallback(
    async (kind: AccountUseSwitch, allowed: boolean) => {
      setSettingAccountUseKind(kind);
      try {
        const { setting } = await setAccountUse(gw, { profileId, kind, allowed });
        setRow((prev) => {
          if (!prev) return prev;
          const prevUses = prev.uses ?? {};
          const prevKind = prevUses[kind] ?? (kind === "agents" ? prev.agentUse : undefined);
          if (!prevKind) return prev;
          const nextKind = {
            ...prevKind,
            allowed,
            ...(setting ? { setting, setterName: undefined } : {}),
          };
          return {
            ...prev,
            uses: { ...prevUses, [kind]: nextKind },
            ...(kind === "agents" ? { agentUse: nextKind } : {}),
          };
        });
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingAccountUseKind(null);
      }
    },
    [gw, profileId, notifyAfterChange],
  );

  const handleSetRouterPaused = useCallback(
    async (paused: boolean) => {
      setPausingRouter(true);
      try {
        const res = await pauseAccountInRouter(gw, { profileId, paused });
        setRow((prev) =>
          prev
            ? { ...prev, routerPaused: res.paused, disabledInRouter: res.paused }
            : prev,
        );
        toast.success(
          res.paused
            ? `${displayName} is paused in ${routerName}.`
            : `${displayName} is resumed in ${routerName}.`,
        );
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't update ${routerName}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPausingRouter(false);
      }
    },
    [gw, profileId, displayName, routerName, notifyAfterChange],
  );

  const handleSetAgentUse = useCallback(
    async (allowed: boolean) => {
      if (row?.uses?.agents) {
        await handleSetAccountUse("agents", allowed);
        return;
      }
      setSettingAgentUse(true);
      try {
        const res = await gw.request("providers.setAgentUse", { profileId, allowed });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        const setting = (res.payload as { agentUse?: AgentUseView["setting"] }).agentUse;
        setRow((prev) =>
          prev?.agentUse
            ? { ...prev, agentUse: { ...prev.agentUse, allowed, ...(setting ? { setting, setterName: undefined } : {}) } }
            : prev,
        );
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingAgentUse(false);
      }
    },
    [gw, profileId, notifyAfterChange, row?.uses?.agents, handleSetAccountUse],
  );

  const handleSetOwnerBilling = useCallback(
    async (mode: OwnerBillingMode | null) => {
      setSettingOwnerBilling(true);
      try {
        const next = await setConnectionOwnerBilling(gw, profileId, { mode });
        setRow((prev) => (prev ? { ...prev, ownerBilling: next } : prev));
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't save billing: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingOwnerBilling(false);
      }
    },
    [gw, profileId, notifyAfterChange],
  );

  const handleSetModelOwnerBilling = useCallback(
    async (modelId: string, mode: OwnerBillingMode | null) => {
      setSettingOwnerBillingModel(modelId);
      try {
        const next = await setModelOwnerBilling(gw, profileId, modelId, mode);
        setRow((prev) => (prev ? { ...prev, ownerBilling: next } : prev));
        notifyAfterChange();
      } catch (err) {
        toast.error(`Couldn't save model billing: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSettingOwnerBillingModel(null);
      }
    },
    [gw, profileId, notifyAfterChange],
  );

  const handleClearModelOwnerBilling = useCallback(async () => {
    setSettingOwnerBilling(true);
    try {
      const next = await setConnectionOwnerBilling(gw, profileId, { clearModelOverrides: true });
      setRow((prev) => (prev ? { ...prev, ownerBilling: next } : prev));
      notifyAfterChange();
    } catch (err) {
      toast.error(`Couldn't reset model overrides: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSettingOwnerBilling(false);
    }
  }, [gw, profileId, notifyAfterChange]);

  const removeAccount = useCallback(
    async (
      opts: {
        acknowledgeDependents?: string;
        acknowledgeReferences?: string;
        removeDerivedCount?: number;
        confirmPlayerOnePlanRemove?: boolean;
        confirmPoolIds?: string[];
        confirmConfigEntries?: string[];
      } = {},
    ) => {
      setRemoving(true);
      try {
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
        const res = await gw.request("onboard.auth.remove", { profileId, ...ack });
        const dependents = accountDependentsLeftOf(res);
        if (dependents) {
          setDependentsAsk({
            name: displayName,
            left: dependents,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
              ? { confirmConfigEntries: opts.confirmConfigEntries }
              : {}),
          });
          return;
        }
        const poolConfirm = poolDisconnectConfirmOf(res);
        if (poolConfirm) {
          setMembershipNote(
            opts.confirmPoolIds && opts.confirmPoolIds.length > 0
              ? "Its pools changed; confirm disconnecting it from these."
              : null,
          );
          setMembershipAsk({
            kind: "disconnect",
            account: { id: profileId, name: displayName },
            pools: poolConfirm.pools,
          });
          return;
        }
        const left = referencesLeftOf(res);
        if (left) {
          setReferencesAsk({
            name: displayName,
            left,
            ...carried,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.confirmConfigEntries && opts.confirmConfigEntries.length > 0
              ? { confirmConfigEntries: opts.confirmConfigEntries }
              : {}),
          });
          return;
        }
        const cfgAsk = configEntriesConfirmOf(res);
        if (cfgAsk) {
          setConfigEntriesAsk({
            name: displayName,
            ask: cfgAsk,
            ...carried,
            ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
            ...(opts.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
            ...(opts.confirmPoolIds && opts.confirmPoolIds.length > 0 ? { confirmPoolIds: opts.confirmPoolIds } : {}),
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          });
          return;
        }
        const plan = playerOnePlanRemoveAskOf(res);
        if (plan) {
          setPlanAsk({
            name: displayName,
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
            name: displayName,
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
          const cleanupNotice = configCleanupNoticeOf(res, displayName);
          if (cleanupNotice) {
            if (cleanupNotice.kind === "error") toast.error(cleanupNotice.message);
            else toast.info(cleanupNotice.message);
          }
          setMembershipAsk(null);
          setMembershipNote(null);
          onOpenChange(false);
          markModelCatalogChanged();
          notifyAfterChange();
        } else {
          toast.error(`Couldn't remove ${displayName}: ${res.error?.message ?? "request failed"}`);
        }
      } catch (err) {
        toast.error(`Couldn't remove ${displayName}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setRemoving(false);
      }
    },
    [gw, profileId, displayName, onOpenChange, notifyAfterChange],
  );

  const handleDisconnectClick = useCallback(() => {
    setMembershipNote(null);
    const affectedIds = new Set<string>([profileId, ...derivedProfileIds]);
    void (async () => {
      let livePools: AccountPoolRef[] = [];
      try {
        const listed = await listAccountPools(gw);
        if (listed.supported) {
          livePools = listed.pools
            .filter((pool) => pool.accountOrder.some((id) => affectedIds.has(id)))
            .map((pool) => ({ id: pool.id, name: pool.name }));
        }
      } catch {
        // Server still enforces `pool_disconnect_confirm` if the account is in any pool.
      }
      setMembershipAsk({
        kind: "disconnect",
        account: { id: profileId, name: displayName },
        pools: livePools,
      });
    })();
  }, [gw, profileId, derivedProfileIds, displayName]);

  const effectiveNow = nowMs ?? Date.now();
  const statusBadge = (
    <AccountStatusBadge
      profileId={profileId}
      notUsedInArc={notUsedInArc}
      operatorDisabled={operatorDisabled}
      extensionNotInstalled={extensionNotInstalled}
      extensionRetired={extensionRetired}
      keyNeverUsed={row?.keyNeverUsed}
      missingExtensionHint={missingExtensionHint}
      suspendedByProvider={suspendedByProvider}
      providerName={displayTitle}
      routerPaused={routerPaused}
      routerSwitchedOff={routerSwitchedOff}
      routerNotServing={routerNotServing}
      routerUnreachable={row?.routerDown === true}
      providerSwitchedOff={providerSwitchedOff}
      needsAddress={!isVia && row?.needsAddress}
      signedOut={signedOut}
      cooldown={cooldown}
      accountIssue={!signedOut && !suspendedByProvider ? healthIssue : null}
      nowMs={effectiveNow}
      compact
      alwaysShowText
      formatRemaining={formatRemainingShort}
    />
  );

  const actions: AccountDetailActions | undefined = gw?.request
    ? {
        profileId,
        providerName: displayTitle,
        accountName: displayName,
        isMachine,
        isOAuth,
        notUsedInArc,
        extensionNotInstalled,
        extensionRetired,
        keyNeverUsed: row?.keyNeverUsed,
        missingExtensionHint,
        managedInLabel: effectiveVia?.label,
        providerSwitchedOff,
        switchingProvider,
        switchOnBillLine: row ? switchOnBillLine(row) : undefined,
        switchOnEndsTrial: row?.switchOnEndsTrial === true,
        onTurnProviderOn: providerSwitchedOff ? () => void handleTurnProviderOn() : undefined,
        canDisable: isProfile,
        operatorDisabled: Boolean(operatorDisabled),
        disabling,
        onTurnOff: isProfile ? (ms) => void handleTurnOff(ms) : undefined,
        onTurnBackOn: operatorDisabled ? () => void handleTurnBackOn() : undefined,
        suspendedByProvider,
        signedOut,
        managedByPlayerOne: isPlayerOneTrialProvider(row?.provider ?? providerId),
        routerSignIn:
          isVia && signedOut && ROUTER_INSTANCE_ID_RE.test(routerInstanceId)
            ? {
                href: routerPanelLaunchPath(routerInstanceId),
                routerLabel: routerName,
                accountName: effectiveAccount?.email?.trim() || effectiveVia?.prefix?.trim() || undefined,
              }
            : undefined,
        // For Player One Trial this opens the plans card; there is no key form (T-1207).
        onSignInAgain:
          !isVia && signedOut
            ? () => setAddOpening({ step: "connect", providerId: row?.provider ?? providerId, profileId })
            : undefined,
        cooldownDescription: cooldown?.profileId ? accountCooldownDescription(cooldown, effectiveNow) : undefined,
        clearingCooldown,
        onClearCooldown: cooldown?.profileId ? () => void handleClearCooldown(false) : undefined,
        routerHold,
        onConfirmRouterHoldClear: routerHold?.requiresConfirm ? () => void handleClearCooldown(true) : undefined,
        onDismissRouterHold: routerHold ? () => setRouterHold(null) : undefined,
        nowMs: effectiveNow,
        test: testState,
        onTest: !isMachine ? () => void handleTest() : undefined,
        refreshing,
        onRefresh:
          isOAuth && !isVia ? () => void handleRefresh() : canRouterSync ? () => void handleSyncRouter() : undefined,
        refreshTitle:
          (isVia || !isOAuth) && canRouterSync ? `Refresh accounts and status from ${routerName}.` : undefined,
        refreshMsg,
        onDismissRefreshMsg: () => setRefreshMsg(undefined),
        removing,
        disconnecting: removing,
        onDisconnectClick: !isVia ? handleDisconnectClick : undefined,
      }
    : undefined;

  return (
    <>
      <ProviderDetailModal
        open={open}
        onOpenChange={onOpenChange}
        providerId={row?.provider ?? providerId}
        profileId={profileId}
        viaLabel={effectiveVia?.label}
        routerManagementHeldUntil={isVia ? row?.routerManagementHeldUntil : undefined}
        title={displayTitle}
        defaultName={effectiveAccount?.email || displayTitle}
        account={effectiveAccount}
        planTier={planTier}
        customName={effectiveCustomName}
        onRename={isProfile && gw?.request ? handleRename : undefined}
        catalogueAccount={row?.catalogueAccount}
        catalogueLinks={row?.catalogueLinks}
        accountKind={row?.accountKind ?? effectiveAccount?.accountKind}
        onPlan={row?.source === "profile" ? savedPlanOf(row) : undefined}
        planUnanswered={row ? planUnanswered(row, usedForAnswer) : false}
        uses={usedForAnswer?.rows ?? fallbackUses}
        onlyHarness={usedForAnswer?.onlyHarness}
        usedFor={
          usedForAnswer && usedForAnswer.rows.length > 0
            ? {
                answer: usedForAnswer,
                accountName: displayName,
                biller: displayTitle,
                nameOf: (id) => accountNames[id],
                meaningIndexUsesEmbedding: meaningIndexUsesProvider(embeddingLists, row?.provider ?? providerId),
                onSwitch: handleSwitchUsedFor,
                onConfirmPlan: handleConfirmPlan,
              }
            : undefined
        }
        accountUses={row?.uses}
        onSetAccountUse={row?.uses ? (kind, allowed) => void handleSetAccountUse(kind, allowed) : undefined}
        settingAccountUseKind={settingAccountUseKind}
        machineOnlyLine={machineOnlyLine}
        machineOverlapLine={overlapLine}
        routerCopy={
          isVia
            ? {
                routerLabel: routerName,
                managementHref: routerManagementHref,
                routerPaused: routerPaused || row?.disabledInRouter === true,
                pausing: pausingRouter,
                onSetRouterPaused: (paused) => void handleSetRouterPaused(paused),
              }
            : undefined
        }
        training={row?.training}
        agentUse={row?.agentUse}
        onSetAgentUse={row?.agentUse ? (allowed) => void handleSetAgentUse(allowed) : undefined}
        settingAgentUse={settingAgentUse}
        ownerBilling={row?.source === "profile" && !isVia ? row.ownerBilling : undefined}
        onSetOwnerBilling={row?.source === "profile" && !isVia ? (mode) => void handleSetOwnerBilling(mode) : undefined}
        onSetModelOwnerBilling={
          row?.source === "profile" && !isVia ? (modelId, mode) => void handleSetModelOwnerBilling(modelId, mode) : undefined
        }
        onClearModelOwnerBilling={row?.source === "profile" && !isVia ? () => void handleClearModelOwnerBilling() : undefined}
        settingOwnerBilling={settingOwnerBilling}
        settingOwnerBillingModel={settingOwnerBillingModel}
        showRouterPanelControls={!isVia && (row?.routerType === "cliproxy" || isCliProxyRouterProviderId(row?.provider ?? providerId))}
        onChangeRouterKey={
          !isVia && isProfile
            ? () =>
                setAddOpening({
                  step: "connect",
                  providerId: row?.provider ?? providerId,
                  profileId,
                  ...(row?.baseUrl ? { address: { current: row.baseUrl } } : {}),
                  rotateKey: true,
                })
            : undefined
        }
        onRouterKeyRotated={() => {
          void loadAccount();
          notifyAfterChange();
        }}
        routerType={isVia ? undefined : row?.routerType}
        statusBadge={statusBadge}
        actions={actions}
      />
      {addOpening ? (
        <AddAccountDialog
          open
          opensOn={addOpening}
          onClose={() => {
            setAddOpening(null);
            void loadAccount();
            notifyAfterChange();
          }}
          onConnected={() => {
            setTestState({ status: "idle" });
            setRefreshMsg(undefined);
            void loadAccount();
            notifyAfterChange();
          }}
          nameOf={(id) => accountNames[id]}
        />
      ) : null}
      <DisconnectReferencesDialog
        mode="account"
        name={dependentsAsk?.name ?? ""}
        left={dependentsAsk?.left ?? null}
        onCancel={() => setDependentsAsk(null)}
        onConfirm={(left) => {
          const target = dependentsAsk;
          setDependentsAsk(null);
          if (target && !left.refuses) {
            void removeAccount({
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
      <DisconnectReferencesDialog
        name={referencesAsk?.name ?? ""}
        left={referencesAsk?.left ?? null}
        onCancel={() => setReferencesAsk(null)}
        onConfirm={(left) => {
          const target = referencesAsk;
          setReferencesAsk(null);
          if (target && !left.refuses) {
            void removeAccount({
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
      <PlayerOnePlanRemoveDialog
        name={planAsk?.name ?? ""}
        ask={planAsk?.ask ?? null}
        onCancel={() => setPlanAsk(null)}
        onConfirm={() => {
          const target = planAsk;
          setPlanAsk(null);
          if (target) {
            void removeAccount({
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
      <DisconnectConfigEntriesDialog
        name={configEntriesAsk?.name ?? ""}
        ask={configEntriesAsk?.ask ?? null}
        onCancel={() => setConfigEntriesAsk(null)}
        onConfirm={(configEntries) => {
          const target = configEntriesAsk;
          setConfigEntriesAsk(null);
          if (target) {
            void removeAccount({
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
      <PoolMembershipDialog
        ask={membershipAsk}
        busy={removing}
        note={membershipNote}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setMembershipAsk(null);
            setMembershipNote(null);
          }
        }}
        onRemove={() => {}}
        onDisconnect={(poolIds) => {
          setMembershipAsk(null);
          setMembershipNote(null);
          void removeAccount(poolIds.length > 0 ? { confirmPoolIds: poolIds } : {});
        }}
      />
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
                  void removeAccount({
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
    </>
  );
}
