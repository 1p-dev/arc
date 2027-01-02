import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Layers,
  PackageX,
  Snowflake,
  UserX,
  WifiOff,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { ProviderLogo } from "@/components/ProviderLogo";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { CreatePoolDialog } from "@/components/settings/pools/CreatePoolDialog";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  createAccountPool,
  DEFAULT_POOL_ID,
  useAccountPools,
  type AccountPool,
} from "@/gateway/accountPools";
import {
  setHarnessPoolBinding,
  type HarnessPoolView,
  type HarnessReadyAccount,
} from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { useProviderUsage } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import {
  getCachedProviderAccounts,
  loadProviderAccounts,
  subscribeProviderAccountsRefresh,
  type ProviderAccount,
} from "@/gateway/providerAccounts";
import { useRoutingProfiles } from "@/gateway/routingProfiles";
import { accountDisplayName } from "@/lib/accountName";
import { disambiguateAccountNames } from "@/lib/accountNameDisambiguate";
import { isAccountNotUsedInArc } from "@/lib/accountUse";
import {
  accountRowTag,
  accountServiceLabel,
  accountServiceLogoId,
  nextDefaultPoolName,
} from "@/lib/accountPoolDisplay";
import { availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import {
  providerSwitchedOffLead,
  providerSwitchedOffTitle,
  switchedOffProviderNames,
} from "./harness-ready-words";
import { HARNESS_STATUS_OFF_CLASS } from "./HarnessVisualParts";
import {
  coolingChip,
  harnessLabel,
  harnessSummaryAccounts,
  PROFILES_PATH,
  standingOf,
} from "./model";

const STATUS_CHIP = "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium";

function ReadyAccountStatusBadge({
  account,
  now,
}: {
  account: HarnessReadyAccount;
  now: number;
}) {
  const standing = standingOf(account, now);
  switch (standing) {
    case "ready":
      return (
        <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,hsl(var(--tone-ok,142_71%_45%))_12%,hsl(var(--card)))] px-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Ready
        </span>
      );
    case "cooling": {
      const chip = coolingChip(account, now);
      return (
        <span
          title={chip.title}
          className={cn(STATUS_CHIP, availabilityToneClasses("intent"))}
        >
          <Snowflake className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {chip.text}
        </span>
      );
    }
    case "not-used-in-arc":
      return (
        <span
          className={cn(STATUS_CHIP, availabilityToneClasses("intent"))}
          title="Use in Arc is off for this account."
          data-not-used-in-arc={account.profileId}
        >
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Not used in Arc
        </span>
      );
    case "parked":
      return (
        <span className={cn(STATUS_CHIP, availabilityToneClasses("intent"))}>
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Turned off
        </span>
      );
    case "disabled-in-router":
      return (
        <span className={cn(STATUS_CHIP, availabilityToneClasses("automatic"))}>
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Disabled in router
        </span>
      );
    case "router-down":
      return (
        <span className={cn(STATUS_CHIP, availabilityToneClasses("automatic"))}>
          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Router unreachable
        </span>
      );
    case "not-serving":
      return (
        <span className={cn(STATUS_CHIP, availabilityToneClasses("automatic"))}>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Not serving
        </span>
      );
    case "signed-out":
      return (
        <span className={cn(STATUS_CHIP, "bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] text-destructive")}>
          <UserX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Signed out
        </span>
      );
    case "needs-ok":
      return (
        <span className={cn(STATUS_CHIP, availabilityToneClasses("automatic"))}>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Needs OK
        </span>
      );
    case "only-when-picked":
      return (
        <span
          className={cn(STATUS_CHIP, availabilityToneClasses("intent"))}
          title="This harness doesn't use it by itself, because another account of this provider is on for chat."
          data-only-when-picked={account.profileId}
        >
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Only when picked
        </span>
      );
    case "provider-switched-off":
      return (
        <span
          className={cn(STATUS_CHIP, HARNESS_STATUS_OFF_CLASS)}
          title={providerSwitchedOffTitle(account)}
          data-provider-switched-off={account.profileId}
        >
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Provider switched off
        </span>
      );
    case "extension-not-installed":
      return (
        <span
          className={cn(STATUS_CHIP, availabilityToneClasses("automatic"))}
          title={
            account.missingExtensionHint?.trim() ||
            "This provider's extension is not installed. Reinstall the extension to resume routing."
          }
          data-extension-not-installed={account.profileId}
        >
          <PackageX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Extension not installed
        </span>
      );
    default:
      return null;
  }
}

/**
 * Derive read-only ready-account preview rows from `view.readyAccounts` (P3-1),
 * falling back cleanly to `view.list` or the selected pool's accounts so the
 * screen stays truthful whether P3-1 is live or running in parallel.
 */
function annotateAccountStates(
  entries: readonly HarnessReadyAccount[],
  byProfile: Readonly<Record<string, ProviderAccount>>,
): HarnessReadyAccount[] {
  return entries.map((entry) => {
    if (entry.state === "provider-switched-off") {
      return entry;
    }
    const info = byProfile[entry.profileId];
    if (entry.state === "not-used-in-arc" || entry.reason === "not_used_in_arc" || isAccountNotUsedInArc(info?.uses)) {
      return {
        ...entry,
        state: "not-used-in-arc" as const,
      };
    }
    if (entry.state !== "parked" && info?.extensionStatus === "extension_not_installed") {
      return {
        ...entry,
        state: "extension-not-installed" as const,
        ...(info.missingExtensionHint ? { missingExtensionHint: info.missingExtensionHint } : {}),
      };
    }
    return entry;
  });
}

function resolvePreviewAccounts(
  view: HarnessPoolView,
  selectedPool: AccountPool | undefined,
  byProfile: Readonly<Record<string, ProviderAccount>>,
): HarnessReadyAccount[] {
  if (Array.isArray(view.readyAccounts) && view.readyAccounts.length > 0) {
    return annotateAccountStates(view.readyAccounts, byProfile);
  }
  if (view.list.length > 0) {
    return annotateAccountStates(
      view.list.map((entry) => {
        const viaLabel = entry.via?.label ?? entry.routerAccount?.routerLabel;
        const standing = standingOf(entry, view.now);
        return {
          profileId: entry.profileId,
          provider: entry.provider,
          served: entry.served,
          label: entry.label,
          planLabel: entry.planLabel,
          via: entry.via?.adapter,
          viaLabel,
          viaRef: entry.via?.ref,
          phrase: entry.phrase,
          canBill: entry.canBill,
          state: standing,
          restingUntil: entry.restingUntil,
          reason: entry.reason,
        };
      }),
      byProfile,
    );
  }
  if (selectedPool && selectedPool.accountOrder.length > 0) {
    return selectedPool.accountOrder.map((profileId) => {
      const info = byProfile[profileId];
      const provider = info?.provider ?? profileId.split(":")[0] ?? "provider";
      const notUsed = isAccountNotUsedInArc(info?.uses);
      const missing = info?.extensionStatus === "extension_not_installed";
      return {
        profileId,
        provider,
        label: info?.customName ?? info?.email ?? undefined,
        planLabel: info?.accountKind === "api" ? undefined : info?.planLabel,
        via: info?.via?.adapter,
        viaLabel: info?.via?.label,
        viaRef: info?.via?.ref,
        state: notUsed
          ? ("not-used-in-arc" as const)
          : missing
            ? ("extension-not-installed" as const)
            : ("ready" as const),
        ...(missing && !notUsed && info?.missingExtensionHint ? { missingExtensionHint: info.missingExtensionHint } : {}),
      };
    });
  }
  return [];
}

function matchingVirtualUsagePlan(
  snap: ProviderUsageSnapshot | undefined,
  viaRef: string | undefined,
  accountKind: ProviderAccount["accountKind"],
): string | undefined {
  if (!snap || !viaRef || accountKind === "api") return undefined;
  if (snap.stale || snap.error || !snap.viaRef || snap.viaRef !== viaRef) return undefined;
  return snap.plan;
}

function previewLogoAndTag(
  entry: HarnessReadyAccount,
  byProfile: Readonly<Record<string, ProviderAccount>>,
  usageSnap?: ProviderUsageSnapshot,
): { logoId: string; name: string; tag: string } {
  const rawCached = byProfile[entry.profileId];
  const entryIsVirtual = Boolean(entry.viaLabel || entry.via || entry.viaRef);
  const cached =
    rawCached &&
    entryIsVirtual === Boolean(rawCached.via) &&
    (!entry.viaRef || !rawCached.via?.ref || rawCached.via.ref === entry.viaRef)
      ? rawCached
      : undefined;
  const serviceName = accountServiceLabel({ provider: entry.provider });
  const logoId = accountServiceLogoId({ provider: entry.provider });
  const name = accountDisplayName({
    accountName: entry.label ?? cached?.customName,
    email: cached?.email,
    providerName: serviceName,
  });
  const viaLabel = entry.viaLabel ?? (entry.via ? cached?.via?.label : undefined);
  const viaRef = entry.viaRef ?? (viaLabel ? cached?.via?.ref : undefined);
  const usagePlan = matchingVirtualUsagePlan(usageSnap, viaRef, cached?.accountKind);
  const tag = accountRowTag(
    {
      id: entry.profileId,
      provider: entry.provider,
      customName: entry.label ?? cached?.customName,
      account: {
        email: cached?.email,
        planLabel: entry.planLabel ?? (cached?.accountKind === "api" ? undefined : cached?.planLabel),
      },
      ...(viaLabel
        ? {
            via: cached?.via ?? {
              adapter: entry.via ?? "router",
              connectionProfileId: "",
              prefix: "",
              ref: viaRef ?? "",
              label: viaLabel,
            },
          }
        : {}),
    },
    { routerLabel: viaLabel, usagePlan },
  );
  return { logoId, name, tag };
}

/**
 * Mode 1 (Endpoint-routed) harness configuration:
 * - Assigned Account Pool dropdown (Default Pool, custom pools, or "+ Create pool…") + Edit pool button
 * - Assigned Routing Profile dropdown linking to Profiles
 * - Read-only preview of ready accounts in the assigned pool (zero duplicate per-harness list editors)
 */
export function HarnessPoolBindingSection({
  view,
  now,
  reload,
}: {
  view: HarnessPoolView;
  now: number;
  reload: () => Promise<boolean>;
}) {
  const gw = useGateway();
  const name = harnessLabel(view.harness);
  const {
    pools,
    defaultPoolId,
    supported: poolsSupported,
    loading: poolsLoading,
    error: poolsError,
    storeUnavailable: poolStoreUnavailable,
    reload: reloadPools,
    setPools,
  } = useAccountPools();
  const { profiles } = useRoutingProfiles();
  const { data: providerUsage } = useProviderUsage();

  const usageByProfile = useMemo(() => {
    const map = new Map<string, ProviderUsageSnapshot>();
    for (const snap of providerUsage?.providers ?? []) {
      if (snap.profileId) map.set(snap.profileId, snap);
    }
    return map;
  }, [providerUsage?.providers]);

  const [byProfile, setByProfile] = useState<Record<string, ProviderAccount>>(
    () => getCachedProviderAccounts()?.byProfile ?? {},
  );
  useEffect(() => {
    let active = true;
    const load = (force = false) => {
      void loadProviderAccounts(gw, { force }).then((data) => {
        if (active && data) setByProfile(data.byProfile);
      });
    };
    load(false);
    const unsub = subscribeProviderAccountsRefresh(() => load(true));
    return () => {
      active = false;
      unsub();
    };
  }, [gw]);

  const [savingBinding, setSavingBinding] = useState(false);
  const [createPoolOpen, setCreatePoolOpen] = useState(false);
  const [savingPool, setSavingPool] = useState(false);

  const isPoolUnreadable = view.poolUnreadable === true;
  const rawPoolId = isPoolUnreadable ? "" : view.poolId?.trim() || "";
  const assignedPoolId = isPoolUnreadable ? "" : rawPoolId || defaultPoolId || DEFAULT_POOL_ID;
  const matchedPool = isPoolUnreadable ? undefined : pools.find((p) => p.id === assignedPoolId);
  const isNamedPool = !isPoolUnreadable && Boolean(rawPoolId) && rawPoolId !== DEFAULT_POOL_ID;
  // A pool missing from `pools.list` while the pool store can't be opened isn't known to be deleted.
  // When an endpoint-routed harness references a deleted non-default pool,
  // runtime fails closed. Never silently pretend it points to Default Pool or leak the raw UUID.
  const isDanglingPool =
    !poolStoreUnavailable &&
    !isPoolUnreadable &&
    isNamedPool &&
    !poolsLoading &&
    !poolsError &&
    poolsSupported &&
    !matchedPool;
  const namedPoolNotLoaded =
    !poolStoreUnavailable &&
    !isPoolUnreadable &&
    isNamedPool &&
    !matchedPool &&
    (poolsLoading || Boolean(poolsError) || !poolsSupported);
  const assignedPool =
    poolStoreUnavailable || isPoolUnreadable || namedPoolNotLoaded || isDanglingPool
      ? undefined
      : (matchedPool ?? pools[0]);
  const assignedProfileId = view.routingProfile ?? view.profile ?? "";

  const previewAccounts = useMemo(
    () =>
      poolStoreUnavailable || isPoolUnreadable || isDanglingPool
        ? []
        : resolvePreviewAccounts(view, assignedPool, byProfile),
    [poolStoreUnavailable, isPoolUnreadable, isDanglingPool, view, assignedPool, byProfile],
  );
  const previewDisplays = useMemo(() => {
    const items = previewAccounts.map((entry) => ({
      entry,
      display: previewLogoAndTag(entry, byProfile, usageByProfile.get(entry.profileId)),
    }));
    const disambiguated = disambiguateAccountNames(
      items.map(({ entry, display }) => ({
        id: entry.profileId,
        name: display.name,
        serviceLabel: accountServiceLabel({ provider: entry.provider }),
      })),
    );
    return new Map(
      items.map(({ entry, display }) => [
        entry.profileId,
        { ...display, name: disambiguated[entry.profileId] ?? display.name },
      ]),
    );
  }, [previewAccounts, byProfile, usageByProfile]);
  const summaryAccounts = useMemo(
    () => harnessSummaryAccounts(view, previewAccounts),
    [view, previewAccounts],
  );
  const readyCount = summaryAccounts.filter((item) => standingOf(item, now) === "ready").length;
  const coolingCount = summaryAccounts.filter((item) => standingOf(item, now) === "cooling").length;
  const chooserPools = useMemo(() => {
    if (isDanglingPool || !assignedPool || (summaryAccounts.length === 0 && !view.poolHasOwnAccounts)) return pools;
    return pools.map((pool) => (pool.id === assignedPool.id ? { ...pool, readyCount } : pool));
  }, [isDanglingPool, assignedPool, summaryAccounts.length, view.poolHasOwnAccounts, pools, readyCount]);
  const switchedOffNames =
    !isDanglingPool && readyCount === 0 && coolingCount === 0
      ? switchedOffProviderNames(summaryAccounts, now)
      : [];
  const accountsPoolHref = `/admin/accounts?pool=${encodeURIComponent(assignedPoolId)}`;

  const handlePoolChange = async (nextValue: string) => {
    if (nextValue === assignedPoolId && !isDanglingPool) return;
    setSavingBinding(true);
    try {
      await setHarnessPoolBinding(gw, view.harness, { poolId: nextValue });
      await reload();
      const targetName = pools.find((p) => p.id === nextValue)?.name ?? "pool";
      toast.success(`${name} now uses ${targetName}.`);
    } catch (err) {
      toast.error(`Couldn't change ${name}'s pool: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingBinding(false);
    }
  };

  const handleProfileChange = async (nextProfileId: string) => {
    if (nextProfileId === assignedProfileId) return;
    setSavingBinding(true);
    try {
      await setHarnessPoolBinding(gw, view.harness, { routingProfile: nextProfileId });
      await reload();
      const profileName = profiles?.find((p) => p.id === nextProfileId)?.label ?? nextProfileId;
      toast.success(`${name} now uses ${profileName}.`);
    } catch (err) {
      toast.error(`Couldn't change ${name}'s routing profile: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingBinding(false);
    }
  };

  const handleCreatePool = async (poolName: string) => {
    setSavingPool(true);
    try {
      const created = await createAccountPool(gw, { name: poolName });
      setPools((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      await setHarnessPoolBinding(gw, view.harness, { poolId: created.id });
      await Promise.all([reloadPools(), reload()]);
      setCreatePoolOpen(false);
      toast.success(`Created ${created.name} and assigned it to ${name}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create pool.");
    } finally {
      setSavingPool(false);
    }
  };

  return (
    <section aria-labelledby="harness-pool-binding-heading" data-harness-pool-binding className="space-y-4">
      <SectionHeader
        headingId="harness-pool-binding-heading"
        title="Account pool & routing"
        testId="harness-pool-header"
        count={
          summaryAccounts.length > 0 ? (
            <>
              <SectionCount value={readyCount} label="ready" />
              {coolingCount > 0 ? `, ${coolingCount} cooling` : ""}
              {summaryAccounts.length > readyCount ? ` of ${summaryAccounts.length}` : ""}
            </>
          ) : undefined
        }
        description={`${name} routes through Arc's endpoint using the accounts in its assigned pool, in that pool's priority order.`}
        actions={
          <Button
            asChild
            variant="outline"
            size="sm"
            className={ADMIN_ACTION_BUTTON_CLASS}
            data-harness-manage-pool-link
          >
            <Link
              to={
                poolStoreUnavailable || isPoolUnreadable || isDanglingPool
                  ? "/admin/accounts"
                  : `/admin/accounts?pool=${encodeURIComponent(assignedPoolId)}`
              }
            >
              Manage in Accounts
            </Link>
          </Button>
        }
      />

      {poolStoreUnavailable ? (
        <Notice role="alert" tone="warning" accent data-harness-pools-unavailable>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>
            The account pools couldn&rsquo;t be read, so {name}&rsquo;s pool can&rsquo;t be shown or changed until they can.
          </NoticeText>
        </Notice>
      ) : isDanglingPool ? (
        <Notice role="alert" tone="warning" accent data-harness-dangling-pool>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>
            The account pool assigned to {name} was deleted. {name} will not run until you choose another pool below.
          </NoticeText>
        </Notice>
      ) : null}

      {switchedOffNames.length > 0 ? (
        <Notice role="status" tone="warning" accent data-harness-provider-switched-off-notice>
          <Ban aria-hidden="true" />
          <NoticeText>
            {providerSwitchedOffLead(switchedOffNames)}{" "}
            <Link to={accountsPoolHref} className="font-medium text-foreground underline underline-offset-2">
              Accounts &amp; Pools
            </Link>
            .
          </NoticeText>
        </Notice>
      ) : null}

      {/* Pool & Routing Profile pickers */}
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Account pool"
          help="Which pool's accounts may run and pay for this harness."
          data-harness-pool-picker-row
          control={() =>
            poolStoreUnavailable ? (
              <span className="text-sm text-muted-foreground" data-harness-pool-unavailable-value>
                Pool not loaded
              </span>
            ) : isPoolUnreadable ? (
              <span className="text-sm text-muted-foreground" data-harness-pool-unavailable-value>
                Pool unavailable
              </span>
            ) : namedPoolNotLoaded ? (
              <span className="text-sm text-muted-foreground" data-harness-pool-unavailable-value>
                Pool not loaded
              </span>
            ) : (
              <AccountPoolChooser
                variant="dropdown"
                label={`${name} account pool`}
                triggerData={{ "data-harness-pool-select": true }}
                className="w-56"
                pools={chooserPools}
                value={isDanglingPool ? rawPoolId : assignedPoolId}
                danglingPoolId={isDanglingPool ? rawPoolId : null}
                disabled={savingBinding}
                onChange={(next) => {
                  if (next !== null) void handlePoolChange(next);
                }}
                onCreatePool={() => setCreatePoolOpen(true)}
              />
            )
          }
        />

        <AdminSettingRow
          title="Routing profile"
          help={
            <>
              Which ordered model list {name} follows inside this pool.{" "}
              <Link to={PROFILES_PATH} className="font-medium text-foreground underline underline-offset-2">
                Edit profiles
              </Link>
            </>
          }
          data-harness-profile-picker-row
          control={() => (
            <Select
              value={assignedProfileId}
              disabled={savingBinding || !profiles || profiles.length === 0}
              onValueChange={(value) => void handleProfileChange(value)}
            >
              <SelectTrigger
                aria-label={`${name} routing profile`}
                className="h-9 w-56 text-sm"
                data-harness-profile-select
              >
                <SelectValue placeholder="Built-in profile" />
              </SelectTrigger>
              <SelectContent>
                {(profiles ?? []).map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {profile.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </div>

      {/* Read-only preview of accounts in the assigned pool */}
      <div className="space-y-2" data-harness-ready-accounts>
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            {poolStoreUnavailable
              ? "Account pools unavailable"
              : isPoolUnreadable
                ? "Pool unavailable"
                : isDanglingPool
                  ? "Assigned pool deleted"
                  : `Accounts in ${assignedPool?.name ?? "this pool"}`}
          </h3>
          {!poolStoreUnavailable && !isPoolUnreadable && !isDanglingPool ? (
            <span className="text-xs text-muted-foreground">Read-only preview · ordered by pool priority</span>
          ) : null}
        </div>

        {poolStoreUnavailable ? (
          <div className={SECTION_LIST_CLASS}>
            <EmptyState
              icon={AlertTriangle}
              title="Account pools couldn’t be read"
              description={`The account pools couldn’t be read, so ${name}’s assigned pool and accounts can’t be shown until they can.`}
            />
          </div>
        ) : isPoolUnreadable ? null : isDanglingPool ? (
          <div className={SECTION_LIST_CLASS}>
            <EmptyState
              icon={AlertTriangle}
              title={`Choose a pool for ${name}`}
              description={`This harness's previous pool no longer exists. Select an active pool above so ${name} can run again.`}
            />
          </div>
        ) : previewAccounts.length === 0 ? (
          <div className={SECTION_LIST_CLASS}>
            <EmptyState
              icon={Layers}
              title={`No accounts in ${assignedPool?.name ?? "this pool"}`}
              description={`Add accounts to this pool in Accounts & Pools so ${name} can run.`}
              action={
                <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
                  <Link to={`/admin/accounts?pool=${encodeURIComponent(assignedPoolId)}`}>Open Accounts</Link>
                </Button>
              }
            />
          </div>
        ) : (
          <ul
            aria-label={`Accounts in ${assignedPool?.name ?? "this pool"}`}
            className={cn(SECTION_LIST_CLASS, "divide-y divide-border")}
          >
            {previewAccounts.map((entry, idx) => {
              const display =
                previewDisplays.get(entry.profileId) ??
                previewLogoAndTag(entry, byProfile, usageByProfile.get(entry.profileId));
              const standing = standingOf(entry, now);
              const mutedRow = standing === "extension-not-installed" || standing === "not-used-in-arc";
              return (
                <li
                  key={entry.profileId}
                  data-harness-preview-account={entry.profileId}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5",
                    mutedRow && UNAVAILABLE_CONFIG_ROW_CLASSES,
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                      {idx + 1}
                    </span>
                    <ProviderLogo
                      providerId={display.logoId}
                      name={display.name}
                      className="h-5 w-5 shrink-0 rounded"
                    />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{display.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{display.tag}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <ReadyAccountStatusBadge account={entry} now={now} />
                    {entry.phrase ? <BillingChip phrase={entry.phrase} /> : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <CreatePoolDialog
        open={createPoolOpen}
        defaultName={nextDefaultPoolName(pools)}
        busy={savingPool}
        onOpenChange={setCreatePoolOpen}
        onCreate={handleCreatePool}
      />
    </section>
  );
}
