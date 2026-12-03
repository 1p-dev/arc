import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { DisconnectReferencesDialog } from "@/components/settings/DisconnectReferencesDialog";
import { RouterDerivedRemoveDialog } from "@/components/settings/RouterDerivedRemoveDialog";
import { referencesLeftOf, type ReferencesLeft } from "@/gateway/disconnectReferences";
import { routerDerivedRemoveAskOf, type RouterDerivedRemoveAsk } from "@/gateway/routerDerivedRemove";
import { useGateway } from "@/gateway/hooks";
import type { ProviderAccount } from "@/gateway/jobsApi";
import {
  clearAccountCooldown,
  invalidateProviderUsage,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
} from "@/gateway/providerUsage";
import { readUsedFor, setUsedForPlace, type AccountPlace, type UsedForAnswer, type UsedForRow } from "@/gateway/accountUsedFor";
import { accountTestFailureTitle, accountTestPassLine, testAccount } from "@/gateway/accountTest";
import { setConnectionOwnerBilling, setModelOwnerBilling } from "@/gateway/ownerBillingApi";
import type { AccountKind } from "@/lib/accountKind";
import type { AgentUseView } from "@/lib/agentUse";
import type { OwnerBillingMode, OwnerBillingView } from "@/lib/ownerBilling";
import { cooldownSentence } from "@/lib/cooldown-copy";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { formatTimeUntil } from "@/lib/duration";
import { providerDisplayName } from "@/lib/provider-display";
import type { ProviderAccountNotes } from "@/lib/providerConnectCards";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import type { ProviderPageLinks } from "@/lib/provider-links";
import { signInNoAnswerMessage } from "@/lib/signInErrors";
import { parseRouterAccount, routerAccountTitle, routerPlanName, type RouterAccountFacts } from "@/lib/routerDerivedAccount";
import { isCliProxyRouterProviderId, syncRouterPanel } from "@/gateway/routerPanelApi";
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
  catalogueAccount?: ProviderAccountNotes;
  catalogueLinks?: ProviderPageLinks;
  disabled?: { until: number | null; setAt: number; note?: string };
  providerSwitchedOff?: boolean;
  needsAddress?: boolean;
  baseUrl?: string;
  routerType?: "cliproxy";
  routerAccount?: RouterAccountFacts;
  agentUse?: AgentUseView;
  ownerBilling?: OwnerBillingView;
  machineSignIn?: { nodeId: string; status: string };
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
  nowMs?: number;
  onChanged?: () => void;
}) {
  const gw = useGateway();
  const [row, setRow] = useState<StatusAccountRow | null>(null);
  const [accountNames, setAccountNames] = useState<Record<string, string>>({});
  const [usedForAnswer, setUsedForAnswer] = useState<UsedForAnswer | null>(null);
  const [testState, setTestState] = useState<AccountDetailTestState>({ status: "idle" });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<AccountDetailRefreshState | undefined>(undefined);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [switchingProvider, setSwitchingProvider] = useState(false);
  const [settingAgentUse, setSettingAgentUse] = useState(false);
  const [settingOwnerBilling, setSettingOwnerBilling] = useState(false);
  const [settingOwnerBillingModel, setSettingOwnerBillingModel] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [referencesAsk, setReferencesAsk] = useState<{
    name: string;
    left: ReferencesLeft;
    removeDerivedCount?: number;
  } | null>(null);
  const [derivedAsk, setDerivedAsk] = useState<{
    name: string;
    ask: RouterDerivedRemoveAsk;
    acknowledgeReferences?: string;
  } | null>(null);
  const [addOpening, setAddOpening] = useState<AddAccountOpening | null>(null);

  const loadAccount = useCallback(async () => {
    if (!open || !profileId || !gw?.request) return;
    try {
      const [statusRes, usedRes] = await Promise.all([
        gw.request("onboard.status", {}).catch(() => null),
        readUsedFor(gw, profileId).catch(() => null),
      ]);
      if (usedRes) {
        setUsedForAnswer(usedRes);
      }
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
            catalogueAccount?: ProviderAccountNotes;
            catalogueLinks?: ProviderPageLinks;
            disabled?: { until: number | null; setAt: number; note?: string };
            providerSwitchedOff?: boolean;
            needsAddress?: boolean;
            baseUrl?: string;
            routerType?: "cliproxy";
            routerAccount?: unknown;
            agentUse?: AgentUseView;
            ownerBilling?: OwnerBillingView;
            machineSignIn?: { nodeId: string; status: string };
          }>;
        };
        const names: Record<string, string> = {};
        for (const entry of payload.providers ?? []) {
          const id = (entry as { id?: string }).id ?? entry.profileId ?? `${entry.provider}:default`;
          const parsedRouterAccount = parseRouterAccount(entry.routerAccount);
          const providerLabel = providerDisplayName(entry.provider);
          names[id] =
            entry.customName?.trim() ||
            (parsedRouterAccount ? routerAccountTitle(parsedRouterAccount, providerLabel) : undefined) ||
            entry.account?.email ||
            providerLabel;
          if (id === profileId) {
            setRow({
              ...entry,
              profileId: id,
              ...(parsedRouterAccount ? { routerAccount: parsedRouterAccount } : { routerAccount: undefined }),
            });
          }
        }
        setAccountNames(names);
      }
    } catch {
      // Keep fallback chip data when gateway status cannot be read.
    }
  }, [open, profileId, gw]);

  useEffect(() => {
    if (!open) {
      setConfirmRemove(false);
      setTestState({ status: "idle" });
      setRefreshMsg(undefined);
      return;
    }
    void loadAccount();
  }, [open, loadAccount]);

  useEffect(
    () => () => {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    },
    [],
  );

  const effectiveAccount = row?.account ?? account ?? null;
  const effectiveCustomName = row?.customName ?? effectiveAccount?.customName;
  const displayTitle = providerDisplayName(row?.provider ?? providerId) || title;
  const derivedDefaultName = row?.routerAccount ? routerAccountTitle(row.routerAccount, displayTitle) : undefined;
  const displayName = effectiveCustomName || derivedDefaultName || effectiveAccount?.email || displayTitle;
  const operatorDisabled = activeDisable(row);
  const providerSwitchedOff = row?.providerSwitchedOff === true;
  const routerSwitchedOff = !operatorDisabled && row?.routerAccount?.disabledInRouter === true;
  const routerNotServing = !operatorDisabled && !routerSwitchedOff && row?.routerAccount?.notServing === true;
  const signedOut = healthIssue?.reason === "auth_permanent";
  const isOAuth = row ? row.type === "oauth" : effectiveAccount?.profileSource === "oauth";
  const isProfile = row ? row.source === "profile" : Boolean(profileId);
  const isMachine = Boolean(row?.machineSignIn);
  const isRouterDerived = Boolean(row?.routerAccount);
  const routerInstanceId = row?.provider ?? providerId;
  const isRouterOwn =
    !isRouterDerived && (row?.routerType === "cliproxy" || isCliProxyRouterProviderId(routerInstanceId));
  const canRouterSync =
    !providerSwitchedOff && (isRouterDerived || (isRouterOwn && isProfile && !row?.needsAddress));
  const routerName =
    (row?.routerAccount?.from ? accountNames[row.routerAccount.from] : undefined) || displayTitle;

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
        const reason = res.error?.message ?? "Player One gave no reason";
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

  const handleClearCooldown = useCallback(async () => {
    setClearingCooldown(true);
    try {
      await clearAccountCooldown(gw, profileId);
      toast.success(`${displayTitle} cooldown cleared`);
      notifyAfterChange();
    } catch (err) {
      toast.error(`Couldn't clear cooldown: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingCooldown(false);
    }
  }, [gw, profileId, displayTitle, notifyAfterChange]);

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
    async (kind: RoutingKind, place: AccountPlace) => {
      try {
        const { clearedAllowed } = await setUsedForPlace(gw, { profileId, kind, place });
        if (clearedAllowed.length > 0) {
          const count = clearedAllowed.length === 1 ? "1 model" : `${clearedAllowed.length} models`;
          toast.success(
            `${count} allowed one by one for ${ROUTING_KIND_LABELS[kind]} on ${displayTitle} switched off with it.`,
          );
        }
      } catch (err) {
        toast.error(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      }
      const fresh = await readUsedFor(gw, profileId).catch(() => null);
      if (fresh) setUsedForAnswer(fresh);
      notifyAfterChange();
    },
    [gw, profileId, displayTitle, notifyAfterChange],
  );

  const handleSetAgentUse = useCallback(
    async (allowed: boolean) => {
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
    [gw, profileId, notifyAfterChange],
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
    async (opts: { acknowledgeReferences?: string; removeDerivedCount?: number } = {}) => {
      setRemoving(true);
      try {
        const ack = {
          ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
          ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
        };
        const res = await gw.request("onboard.auth.remove", { profileId, ...ack });
        const left = referencesLeftOf(res);
        if (left) {
          setReferencesAsk({
            name: displayName,
            left,
            ...(opts.removeDerivedCount !== undefined ? { removeDerivedCount: opts.removeDerivedCount } : {}),
          });
          return;
        }
        const derived = routerDerivedRemoveAskOf(res);
        if (derived) {
          setDerivedAsk({
            name: displayName,
            ask: derived,
            ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
          });
          return;
        }
        if (res.ok) {
          onOpenChange(false);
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

  const handleRemoveClick = useCallback(() => {
    if (confirmRemove) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmRemove(false);
      void removeAccount();
    } else {
      setConfirmRemove(true);
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = setTimeout(() => setConfirmRemove(false), 3000);
    }
  }, [confirmRemove, removeAccount]);

  const effectiveNow = nowMs ?? Date.now();
  const routerCooldown =
    row?.routerAccount?.retryAt && row.routerAccount.retryAt > effectiveNow
      ? {
          reason: (row.routerAccount.quotaBlocked ? "rate_limit" : "overloaded") as ProviderAccountCooldown["reason"],
          until: row.routerAccount.retryAt,
        }
      : null;
  const effectiveCooldown = cooldown ?? routerCooldown;
  const routerUnavailableIssue =
    !signedOut && !operatorDisabled && !routerSwitchedOff && !providerSwitchedOff && row?.routerAccount?.unavailable
      ? {
          reason: "unknown" as const,
          title: "Unavailable in CLIProxyAPI",
          message: "The router marked this account unavailable.",
        }
      : null;
  const routerSignInFailed =
    row?.routerAccount?.signInFailed === true
      ? "Sign-in failed in CLIProxyAPI. Sign in again in the router's own panel."
      : undefined;
  const statusBadge = (
    <AccountStatusBadge
      profileId={profileId}
      operatorDisabled={operatorDisabled}
      routerSwitchedOff={routerSwitchedOff}
      routerNotServing={routerNotServing}
      providerSwitchedOff={providerSwitchedOff}
      needsAddress={!isRouterDerived && row?.needsAddress}
      signedOut={signedOut}
      cooldown={effectiveCooldown}
      accountIssue={!signedOut ? (healthIssue ?? routerUnavailableIssue) : null}
      lastSignInFailed={routerSignInFailed}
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
        routerAccount: Boolean(row?.routerAccount),
        providerSwitchedOff,
        switchingProvider,
        onTurnProviderOn: providerSwitchedOff ? () => void handleTurnProviderOn() : undefined,
        canDisable: isProfile,
        operatorDisabled: Boolean(operatorDisabled),
        disabling,
        onTurnOff: isProfile ? (ms) => void handleTurnOff(ms) : undefined,
        onTurnBackOn: operatorDisabled ? () => void handleTurnBackOn() : undefined,
        signedOut,
        onSignInAgain: signedOut ? () => setAddOpening({ step: "connect", providerId, profileId }) : undefined,
        cooldownDescription: cooldown?.profileId ? cooldownSentence(cooldown.reason, cooldown.until, effectiveNow) : undefined,
        clearingCooldown,
        onClearCooldown: cooldown?.profileId ? () => void handleClearCooldown() : undefined,
        test: testState,
        onTest: !isMachine ? () => void handleTest() : undefined,
        refreshing,
        onRefresh: isOAuth ? () => void handleRefresh() : canRouterSync ? () => void handleSyncRouter() : undefined,
        refreshTitle: !isOAuth && canRouterSync ? `Refresh accounts and status from ${routerName}.` : undefined,
        refreshMsg,
        onDismissRefreshMsg: () => setRefreshMsg(undefined),
        removing,
        confirmRemove,
        onRemoveClick: !row?.routerAccount ? handleRemoveClick : undefined,
      }
    : undefined;

  return (
    <>
      <ProviderDetailModal
        open={open}
        onOpenChange={onOpenChange}
        providerId={providerId}
        profileId={profileId}
        {...(row?.routerAccount
          ? {
              routerAccount: {
                type: row.routerAccount.type,
                routerName,
                ...(row.routerAccount.label ? { label: row.routerAccount.label } : {}),
              },
            }
          : {})}
        title={displayTitle}
        defaultName={row?.routerAccount ? routerAccountTitle(row.routerAccount, displayTitle) : effectiveAccount?.email || displayTitle}
        account={effectiveAccount}
        planTier={
          planTier ??
          (row?.routerAccount ? routerPlanName(row.routerAccount.type, row.routerAccount.plan) : undefined)
        }
        customName={effectiveCustomName}
        onRename={isProfile && gw?.request ? handleRename : undefined}
        catalogueAccount={row?.catalogueAccount}
        catalogueLinks={row?.catalogueLinks}
        accountKind={row?.accountKind}
        onPlan={row?.source === "profile" ? row.accountPlan === true : undefined}
        uses={usedForAnswer?.rows ?? fallbackUses}
        onlyHarness={usedForAnswer?.onlyHarness}
        usedFor={
          usedForAnswer && usedForAnswer.rows.length > 0
            ? {
                answer: usedForAnswer,
                accountName: displayName,
                biller: displayTitle,
                nameOf: (id) => accountNames[id],
                ...(row?.routerAccount ? { routerName } : {}),
                onSwitch: handleSwitchUsedFor,
              }
            : undefined
        }
        agentUse={row?.agentUse}
        onSetAgentUse={row?.agentUse ? (allowed) => void handleSetAgentUse(allowed) : undefined}
        settingAgentUse={settingAgentUse}
        ownerBilling={row?.source === "profile" && !isRouterDerived ? row.ownerBilling : undefined}
        onSetOwnerBilling={row?.source === "profile" && !isRouterDerived ? (mode) => void handleSetOwnerBilling(mode) : undefined}
        onSetModelOwnerBilling={
          row?.source === "profile" && !isRouterDerived ? (modelId, mode) => void handleSetModelOwnerBilling(modelId, mode) : undefined
        }
        onClearModelOwnerBilling={row?.source === "profile" && !isRouterDerived ? () => void handleClearModelOwnerBilling() : undefined}
        settingOwnerBilling={settingOwnerBilling}
        settingOwnerBillingModel={settingOwnerBillingModel}
        showRouterPanelControls={!isRouterDerived && (row?.routerType === "cliproxy" || isCliProxyRouterProviderId(providerId))}
        routerType={isRouterDerived ? undefined : row?.routerType}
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
        name={referencesAsk?.name ?? ""}
        left={referencesAsk?.left ?? null}
        onCancel={() => setReferencesAsk(null)}
        onConfirm={(left) => {
          const target = referencesAsk;
          setReferencesAsk(null);
          if (target) {
            void removeAccount({
              acknowledgeReferences: left.fingerprint,
              ...(target.removeDerivedCount !== undefined ? { removeDerivedCount: target.removeDerivedCount } : {}),
            });
          }
        }}
      />
      <RouterDerivedRemoveDialog
        name={derivedAsk?.name ?? ""}
        ask={derivedAsk?.ask ?? null}
        nameOf={(id) => accountNames[id]}
        onCancel={() => setDerivedAsk(null)}
        onConfirm={(ask) => {
          const target = derivedAsk;
          setDerivedAsk(null);
          if (target) {
            void removeAccount({
              removeDerivedCount: ask.derivedCount,
              ...(target.acknowledgeReferences ? { acknowledgeReferences: target.acknowledgeReferences } : {}),
            });
          }
        }}
      />
    </>
  );
}
