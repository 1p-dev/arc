import { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, Ban, ExternalLink, Info, MapPinOff, RefreshCw, Settings2, WifiOff } from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import {
  getRouterPanelStatus,
  isRouterManagementLink,
  ROUTER_INSTANCE_ID_RE,
  ROUTER_SYNC_FAILURE_TEXT,
  routerPanelLaunchPath,
  type RouterPanelStatus,
} from "@/gateway/routerPanelApi";
import { routerLocationLabel } from "@/lib/accountPoolDisplay";
import { SWITCH_ON_CAN_BILL, SWITCH_ON_ENDS_TRIAL } from "@/lib/billingPhrase";
import { availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { providerDisplayName } from "@/lib/provider-display";
import { extractHeldRouterAccounts } from "@/lib/routerHeldAccounts";
import { managementHeldSentence } from "@/lib/routerManagementHold";
import { cn } from "@/lib/utils";

export type RouterConnectionCardItem = {
  id: string;
  provider: string;
  name: string;
  baseUrl?: string;
  syncedCount: number;
  needsAddress?: boolean;
  notUsedInArc?: boolean;
  providerSwitchedOff?: boolean;
  /** Switching the router back on can add to a bill, through its accounts. */
  switchOnCanBill?: boolean;
  /** Switching the router back on ends the Player One free trial. */
  switchOnEndsTrial?: boolean;
  /** True while the router is being switched back on. */
  switchingOn?: boolean;
  operatorDisabled?: boolean;
  unreachable?: boolean;
  unreachableUntil?: number;
  /** The router refused the management key: usage and sync wait until then (epoch ms). Chat still goes out. */
  managementHeldUntil?: number;
  unpinnedPoolOn?: boolean;
  /** True when the router connection is waiting for the operator's OK (Finish setup / Allow). */
  stepOffered?: boolean;
  /** True when the router's own connection is allowed for automatic chat. */
  chatOn?: boolean;
  syncing?: boolean;
};

function RouterCard({
  router,
  onSync,
  onOpenSettings,
  onSwitchOn,
  onFinishSetup,
  flat,
}: {
  router: RouterConnectionCardItem;
  onSync: () => void;
  onOpenSettings: () => void;
  onSwitchOn?: () => void;
  onFinishSetup?: () => void;
  flat: boolean;
}) {
  const gw = useGateway();
  const [panelStatus, setPanelStatus] = useState<RouterPanelStatus | null>(null);
  const [statusTick, setStatusTick] = useState(0);
  const wasSyncingRef = useRef(Boolean(router.syncing));

  useEffect(() => {
    const isSyncing = Boolean(router.syncing);
    if (wasSyncingRef.current && !isSyncing) {
      setStatusTick((n) => n + 1);
    }
    wasSyncingRef.current = isSyncing;
  }, [router.syncing]);

  useEffect(() => {
    let active = true;
    if (!ROUTER_INSTANCE_ID_RE.test(router.provider)) return undefined;
    void getRouterPanelStatus(gw, router.provider)
      .then((status) => {
        if (active) setPanelStatus(status);
      })
      .catch(() => {
        if (active) setPanelStatus(null);
      });
    return () => {
      active = false;
    };
  }, [gw, router.provider, statusTick]);

  const directManagementHref = isRouterManagementLink(panelStatus?.links?.management, "")
    ? panelStatus?.links?.management
    : undefined;
  const managementHref = panelStatus?.ready ? routerPanelLaunchPath(router.provider) : directManagementHref;
  const keyRejected = panelStatus?.reason === "management_key_invalid";
  const locationLabel = routerLocationLabel(router.baseUrl);
  const syncedText = `${router.syncedCount} ${router.syncedCount === 1 ? "synced account" : "synced accounts"}`;
  // Why accounts are not listed, in plain words (T-1209). A rejected Vault item has its own chip instead.
  // A refused key that Arc is holding gets the held-key line below, which also says what waits and until when; the
  // short reason here would say it twice (T-1209, #1185 + #1188).
  const refusalShownBelow = panelStatus?.syncFailure === "key_refused" && router.managementHeldUntil !== undefined;
  const syncFailureText =
    panelStatus?.syncFailure && !keyRejected && !refusalShownBelow
      ? ROUTER_SYNC_FAILURE_TEXT[panelStatus.syncFailure]
      : undefined;
  const heldAccounts = extractHeldRouterAccounts(panelStatus);
  const routerHealthyAndOn =
    !router.needsAddress &&
    !keyRejected &&
    !router.unreachable &&
    !router.notUsedInArc &&
    !router.providerSwitchedOff &&
    !router.operatorDisabled;
  const needsAllow = Boolean(router.stepOffered && routerHealthyAndOn);
  const showChatOn = Boolean(router.syncedCount === 0 && router.chatOn === true && routerHealthyAndOn && !needsAllow);

  let statusChip: React.ReactNode = null;
  if (router.needsAddress) {
    statusChip = (
      <span
        data-router-status="needs-address"
        data-needs-address={router.id}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] px-2 text-xs font-medium text-destructive"
      >
        <MapPinOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Needs address
      </span>
    );
  } else if (keyRejected) {
    statusChip = (
      <span
        data-router-status="key-rejected"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] px-2 text-xs font-medium text-destructive"
        title={panelStatus?.reasonDetail ?? "Management key rejected by the router."}
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Management key rejected
      </span>
    );
  } else if (router.unreachable) {
    statusChip = (
      <span
        data-router-status="unreachable"
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium",
          availabilityToneClasses("automatic"),
        )}
        title="Router is unreachable right now (retrying after 20 s backoff)."
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Unreachable
      </span>
    );
  } else if (router.notUsedInArc) {
    statusChip = (
      <span
        data-router-status="not-used-in-arc"
        data-not-used-in-arc={router.id}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium",
          availabilityToneClasses("intent"),
        )}
      >
        <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Not used in Arc
      </span>
    );
  } else if (router.providerSwitchedOff || router.operatorDisabled) {
    statusChip = (
      <span
        data-router-status="off"
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium",
          availabilityToneClasses("intent"),
        )}
      >
        <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Off
      </span>
    );
  } else if (needsAllow) {
    statusChip = (
      <span
        data-router-status="finish-setup"
        data-step-offered-chip={router.id}
        title="Waiting for your OK: chat won't use this connection until you allow it."
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,hsl(var(--status-warn))_14%,hsl(var(--card)))] px-2 text-xs font-medium text-[hsl(var(--tone-warning-fg))]"
      >
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Finish setup
      </span>
    );
  }

  return (
    <div
      data-router-connection-card={router.id}
      className={cn(
        flat ? "px-3 py-3" : "rounded-2xl bg-card px-4 py-3 shadow-surface",
        router.notUsedInArc && UNAVAILABLE_CONFIG_ROW_CLASSES,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <ProviderLogo providerId={router.provider} name={router.name} className="h-6 w-6 shrink-0 rounded" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{router.name}</span>
              {statusChip}
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {locationLabel} · {syncedText}
              {syncFailureText ? <span data-router-sync-failure={panelStatus?.syncFailure}> · {syncFailureText}</span> : null}
              {heldAccounts.length > 0 ? ` · ${heldAccounts.length} held by direct sign-in` : ""}
              {showChatOn ? (
                <span data-router-chat-on={router.id}> · Chat on</span>
              ) : router.unpinnedPoolOn === false ? (
                " · Unpinned pool off"
              ) : null}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {managementHref && !router.needsAddress ? (
            <Button
              asChild
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
            >
              <a href={managementHref} target="_blank" rel="noopener noreferrer" data-router-open-management={router.provider}>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Open Management
              </a>
            </Button>
          ) : null}

          {router.providerSwitchedOff && (router.switchOnCanBill || router.switchOnEndsTrial) && onSwitchOn ? (
            <span className="text-xs text-muted-foreground">
              {[
                router.switchOnCanBill ? SWITCH_ON_CAN_BILL : undefined,
                router.switchOnEndsTrial ? SWITCH_ON_ENDS_TRIAL : undefined,
              ]
                .filter(Boolean)
                .join(" ")}
            </span>
          ) : null}
          {router.providerSwitchedOff && onSwitchOn ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={router.switchingOn}
              onClick={onSwitchOn}
              data-router-switch-on={router.id}
              className="h-8 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
            >
              {`Switch ${providerDisplayName(router.provider)} on`}
            </Button>
          ) : null}

          {!router.needsAddress && !router.providerSwitchedOff ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={router.syncing}
              onClick={onSync}
              data-router-refresh={router.provider}
              className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5 shrink-0", router.syncing && "animate-spin")}
                aria-hidden="true"
              />
              {router.syncing ? "Syncing…" : "Sync"}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenSettings}
            data-router-settings={router.id}
            aria-label={`${router.name}: details`}
            className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Settings
          </Button>
        </div>
      </div>

      {needsAllow && onFinishSetup ? (
        <div
          data-router-allow-wait={router.id}
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[color-mix(in_srgb,hsl(var(--status-warn))_10%,hsl(var(--card)))] px-3 py-2 text-xs"
        >
          <span className="text-foreground">
            {router.syncedCount === 0 || router.chatOn !== true
              ? "Chat won't use this connection until you click Allow."
              : "Waiting for your OK: click Allow to finish setup."}
          </span>
          <Button
            type="button"
            size="sm"
            onClick={onFinishSetup}
            data-router-allow={router.id}
            className="h-7 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            Allow
          </Button>
        </div>
      ) : null}

      {router.managementHeldUntil !== undefined ? (
        <p
          className="mt-2.5 flex items-start gap-1.5 border-t border-border/60 pt-2.5 text-xs text-muted-foreground"
          data-router-management-held={router.provider}
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
          <span>{managementHeldSentence(router.managementHeldUntil, Date.now())}</span>
        </p>
      ) : null}

      {heldAccounts.length > 0 ? (
        <ul
          className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2.5"
          aria-label="Router accounts held by a direct sign-in"
          data-router-held-accounts={router.provider}
        >
          {heldAccounts.map((item) => (
            <li
              key={item.key}
              data-router-held-account
              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Info className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
                <span>{item.displayName}</span>
              </span>
              <span className="text-muted-foreground">{item.statusText}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Compact Routers connection section shown at the top of Admin > Accounts & Pools.
 */
export function RoutersConnectionBlock({
  routers,
  onSync,
  onOpenSettings,
  onSwitchOn,
  onFinishSetup,
  flat = false,
}: {
  routers: readonly RouterConnectionCardItem[];
  onSync: (routerId: string) => void;
  onOpenSettings: (routerId: string) => void;
  onSwitchOn?: (routerId: string) => void;
  onFinishSetup?: (routerId: string) => void;
  /** The block stands on a surface of a card's own colour, so each router is a row between lines. */
  flat?: boolean;
}) {
  if (routers.length === 0) return null;

  return (
    <section aria-labelledby="accounts-routers-heading" className="space-y-2.5 pb-1" data-routers-section>
      <div className="flex items-baseline justify-between gap-2">
        <h3 id="accounts-routers-heading" className="text-sm font-semibold text-foreground">
          Routers
        </h3>
        <span className="text-xs text-muted-foreground">
          Accounts behind a router appear in the list below
        </span>
      </div>
      <div className={flat ? "divide-y divide-[hsl(var(--divider))] border-y border-[hsl(var(--divider))]" : "space-y-2"}>
        {routers.map((router) => (
          <RouterCard
            key={router.id}
            router={router}
            flat={flat}
            onSync={() => onSync(router.id)}
            onOpenSettings={() => onOpenSettings(router.id)}
            onSwitchOn={onSwitchOn ? () => onSwitchOn(router.id) : undefined}
            onFinishSetup={onFinishSetup ? () => onFinishSetup(router.id) : undefined}
          />
        ))}
      </div>
    </section>
  );
}
