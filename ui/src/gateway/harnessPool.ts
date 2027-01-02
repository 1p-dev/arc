import { useCallback, useEffect, useRef, useState } from "react";
import type { BillingPhrase } from "@/lib/billingPhrase";
import type { GatewayClient } from "./client";
import { useGateway, useGatewayStatus } from "./hooks";
import { isAutoPick, type RoutingRule, type RoutingTable } from "./routing";
import { useVisiblePolling } from "./useVisiblePolling";

/**
 * A coding harness's view, for Admin > Harnesses (`harnesses.pool.get` and
 * `harnesses.settings.set`).
 *
 * Supports the P3-1/P3-2 two-mode wire contract with graceful fallback:
 * - Endpoint-routed harnesses consume a shared Account Pool (`poolId`) and a
 *   Routing Profile (`routingProfile`), plus read-only `readyAccounts`.
 * - Machine-signed-in harnesses (Antigravity) list paired Sidekick `machines`
 *   with sign-in status, quota state, active vs stale sessions, and `defaultMachineId`.
 */

export const HARNESS_POOL_METHOD = "harnesses.pool.get";

/** Technical harness transport mode (canon: runtime/src/canon/harnesses/). */
export type HarnessTransportMode = "endpoint-routed" | "machine-signed-in";

/** What a harness does when its account reaches a limit (the rule's `onLimit`; absent reads as `fallover`). */
export type HarnessOnLimit = "fallover" | "wait";

export type HarnessPoolAccount = {
  profileId: string;
  label?: string;
  canBill: boolean;
  restingUntil?: number;
  reason?: string;
};

export type HarnessPoolProvider = { provider: string; accounts: HarnessPoolAccount[] };

export type HarnessPoolEntryState =
  | "ready"
  | "cooling"
  | "parked"
  | "not-used-in-arc"
  | "signed-out"
  | "needs-ok"
  | "only-when-picked"
  | "provider-switched-off"
  | "extension-not-installed";

/** Read-only preview row for an account in an endpoint-routed harness's assigned pool. */
export type HarnessReadyAccount = {
  profileId: string;
  provider: string;
  served?: boolean;
  label?: string;
  planLabel?: string;
  via?: string;
  viaLabel?: string;
  viaRef?: string;
  phrase?: BillingPhrase;
  canBill?: boolean;
  state: HarnessPoolEntryState | "disabled-in-router" | "router-down" | "not-serving";
  switchedOffProvider?: string;
  restingUntil?: number;
  reason?: string;
  missingExtensionHint?: string;
};

/** Legacy list entry kept for graceful fallback when talking to an un-upgraded runtime. */
export type HarnessPoolListEntry = {
  profileId: string;
  provider: string;
  phrase: BillingPhrase;
  canBill: boolean;
  family?: boolean;
  label?: string;
  planLabel?: string;
  served?: boolean;
  state: HarnessPoolEntryState;
  restingUntil?: number;
  reason?: string;
  via?: { adapter?: string; label?: string; ref?: string };
  routerAccount?: {
    prefix?: string;
    type?: string;
    plan?: string;
    email?: string;
    routerLabel?: string;
    disabledInRouter?: true;
    notServing?: true;
    routerDown?: true;
  };
};

/**
 * One sign-in on a paired Sidekick machine for a machine-signed-in harness (e.g. Antigravity): the machine's own home,
 * or a sign-in home of an agent's own there (`home`), so one machine can have several rows.
 */
export type HarnessSignedInMachine = {
  nodeId: string;
  /** The machines list's name for this computer; the device name only for a computer outside the list. */
  name?: string;
  /** The sign-in home on the machine (`~/<home>`); absent for the account's own home. */
  home?: string;
  displayName: string;
  online: boolean;
  signedIn: boolean;
  quotaState: string;
  activeSessions: number;
  staleSessions: number;
  extensionStatus?: "installed" | "extension_not_installed";
  missingExtensionHint?: string;
};

export type HarnessSessionState = "idle" | "running" | "error";

/** Where a session runs: its computer by the machines list's name, and the sign-in it uses on a machine-signed-in harness. */
export type HarnessSessionMachine = {
  nodeId?: string;
  home?: string;
  name: string;
  profileId?: string;
  account?: string;
};

export type HarnessPoolSession = {
  sessionKey: string;
  label?: string;
  state: HarnessSessionState;
  mode: "persistent" | "oneshot";
  liveTurn: boolean;
  halted?: true;
  lastActivityAt: number;
  accounts: Array<{ provider: string; profileId: string }>;
  waiting?: { until: number; since: number; reason: "all-accounts-resting" };
  machine?: HarnessSessionMachine;
};

export type HarnessSettingSource = "chosen" | "default";
export type HarnessSettingChoice = "on" | "off";
export type HarnessSettingView = { on: boolean; source: HarnessSettingSource; choice?: HarnessSettingChoice };

export type HarnessSettingsView = {
  maker: string;
  reporting?: HarnessSettingView & { switches: string; alsoStops?: string; note?: string; sources: string[] };
  noReporting?: string;
  connectors?: HarnessSettingView & { service: string; switches: string; doc: string };
};

/** What a reset of damaged settings keeps: everything but the damaged pool, or nothing. */
export type HarnessResetKeeps = "rest" | "nothing";

/**
 * Whether the harness's saved settings can be read. `damaged`: reading again changes nothing, and the operator can
 * reset them. `unavailable`: the store can't be read just now.
 */
export type HarnessStoredSettings =
  | { state: "ok" }
  | { state: "damaged"; resetKeeps: HarnessResetKeeps }
  | { state: "unavailable" };

export type HarnessPoolView = {
  harness: string;
  scope: string;
  /** Absent from an older runtime. When it isn't `ok` the answer names no pool, and its other settings are defaults. */
  storedSettings?: HarnessStoredSettings;
  /** Technical mode declared by the runtime (`endpoint-routed` or `machine-signed-in`). */
  transportMode?: HarnessTransportMode;
  /** Endpoint-routed: assigned Account Pool id (defaults to `"default"`). */
  poolId?: string;
  /** Endpoint-routed: assigned Account Pool display name. */
  poolName?: string;
  /** Endpoint-routed: settings read fine, but looking up the bound pool failed; `poolId` and `poolName` are omitted. */
  poolUnreadable?: true;
  /** Endpoint-routed: assigned Routing Profile id. */
  routingProfile?: string;
  /** Endpoint-routed: read-only preview of ready/status accounts in the assigned pool. */
  readyAccounts?: HarnessReadyAccount[];
  poolHasOwnAccounts?: boolean;
  /** Machine-signed-in (Antigravity): paired Sidekick machines and their sign-in/quota/session counts. */
  machines?: HarnessSignedInMachine[];
  /** Machine-signed-in: default machine nodeId for new sessions. */
  defaultMachineId?: string;
  /**
   * Machine-signed-in: new starts wait while a machine's quota has this percentage or less left (0 = off), the
   * runtime's default, and `chosen` when the operator set one. Older gateways send only `thresholdPercent`.
   */
  quotaHold?: { thresholdPercent: number; defaultPercent?: number; chosen?: true };
  rule: RoutingRule | null;
  onLimit: HarnessOnLimit;
  /** Built-in routing profile id when present. */
  profile?: string;
  /** Legacy list field kept for graceful fallback when `readyAccounts` is absent. */
  list: HarnessPoolListEntry[];
  pools: HarnessPoolProvider[];
  sessions: HarnessPoolSession[];
  /** Sessions outside `sessions` (stopped, or idle over a day): the count, and a page when asked with `older`. */
  olderSessions?: { total: number; sessions?: HarnessPoolSession[]; nextCursor?: string };
  settings?: HarnessSettingsView;
  now: number;
};

export type HarnessSettingsFault = Exclude<HarnessStoredSettings, { state: "ok" }>;

/**
 * What is wrong with a harness's saved settings, or null when they read well or the runtime is too old to say. While
 * there is a fault, never show a pool as chosen (the Default Pool included) or a setting from the saved ones as set.
 */
export function harnessSettingsFault(
  view: Pick<HarnessPoolView, "storedSettings"> | null | undefined,
): HarnessSettingsFault | null {
  const stored = view?.storedSettings;
  if (stored?.state === "damaged") {
    return { state: "damaged", resetKeeps: stored.resetKeeps === "rest" ? "rest" : "nothing" };
  }
  return stored?.state === "unavailable" ? { state: "unavailable" } : null;
}

/** Changes when the harness's saved settings break, are repaired, or name another pool. Null until they are read. */
export function harnessPoolStateKey(
  view: Pick<HarnessPoolView, "storedSettings" | "poolId" | "poolUnreadable"> | null,
): string | null {
  return view
    ? `${view.storedSettings?.state ?? ""}:${view.poolUnreadable ? "unreadable" : (view.poolId ?? "")}`
    : null;
}

/** A harness name as the runtime accepts it (`harnesses.pool.get`, the `harness:<name>` scope). */
export const HARNESS_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function harnessesInTable(table: RoutingTable | null | undefined): string[] {
  const names: string[] = [];
  for (const rule of table?.rules ?? []) {
    for (const when of rule.when) {
      const value = Array.isArray(when.value) ? when.value : [when.value];
      if (when.provider !== "scope" || when.op === "matches") continue;
      for (const entry of value) {
        const name = typeof entry === "string" && entry.startsWith("harness:") ? entry.slice("harness:".length) : "";
        if (HARNESS_NAME.test(name) && !names.includes(name)) names.push(name);
      }
    }
  }
  return names;
}

export function inlineChain(rule: RoutingRule | null): string[] | null {
  if (!rule) return [];
  return "models" in rule.use && !isAutoPick(rule.use) ? rule.use.models : null;
}

const SETTING_METHOD = "harnesses.settings.set";

/** Set a harness's reporting or connectors toggle (`on`, `off`, or `default`). */
export async function setHarnessSetting(
  gw: GatewayClient,
  harness: string,
  setting: "reporting" | "connectors",
  value: HarnessSettingChoice | "default",
): Promise<void> {
  const res = await gw.request(SETTING_METHOD, { harness, setting, value });
  if (!res || !res.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? `${SETTING_METHOD} failed`);
  }
}

/** Bind an endpoint-routed harness to an Account Pool and/or Routing Profile. */
export async function setHarnessPoolBinding(
  gw: GatewayClient,
  harness: string,
  patch: { poolId?: string; routingProfile?: string },
): Promise<void> {
  const res = await gw.request(SETTING_METHOD, {
    harness,
    ...(patch.poolId !== undefined ? { poolId: patch.poolId } : {}),
    ...(patch.routingProfile !== undefined ? { routingProfile: patch.routingProfile } : {}),
  });
  if (!res || !res.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? `${SETTING_METHOD} failed`);
  }
}

/** Set the default paired Sidekick machine for a machine-signed-in harness (e.g. Antigravity). */
export async function setHarnessDefaultMachine(
  gw: GatewayClient,
  harness: string,
  defaultMachineId: string,
): Promise<void> {
  const res = await gw.request(SETTING_METHOD, { harness, defaultMachineId });
  if (!res || !res.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? `${SETTING_METHOD} failed`);
  }
}

/** The quota hold the runtime falls back to when the gateway doesn't say (`DEFAULT_MACHINE_QUOTA_HOLD_PERCENT`). */
export const FALLBACK_QUOTA_HOLD_PERCENT = 3;
/** The highest hold the runtime accepts (`MAX_MACHINE_QUOTA_HOLD_PERCENT`). */
export const MAX_QUOTA_HOLD_PERCENT = 50;

/** Set a machine-signed-in harness's quota hold: a whole percentage from 0 (off) to 50, or `null` for the default. */
export async function setHarnessQuotaHold(
  gw: GatewayClient,
  harness: string,
  quotaHoldPercent: number | null,
): Promise<void> {
  const res = await gw.request(SETTING_METHOD, { harness, quotaHoldPercent });
  if (!res || !res.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? `${SETTING_METHOD} failed`);
  }
}

type PoolRead = { view: HarnessPoolView | null; error: string | null; skewMs: number };
type Held = PoolRead & { harness: string };

const LAST_VIEW = new Map<string, HarnessPoolView>();

/** Forget what each harness last read (a test's way to start from nothing). */
export function forgetHarnessPools(): void {
  LAST_VIEW.clear();
}

export const HARNESS_POOL_POLL_MS = 15_000;

async function readPool(gw: GatewayClient, harness: string): Promise<HarnessPoolView> {
  const res = await gw.request(HARNESS_POOL_METHOD, { harness });
  if (!res.ok) throw new Error((res.error as { message?: string } | undefined)?.message ?? "harnesses.pool.get failed");
  const payload = res.payload as Partial<HarnessPoolView> | undefined;
  return {
    harness,
    scope: `harness:${harness}`,
    rule: null,
    onLimit: "fallover",
    list: [],
    pools: [],
    sessions: [],
    now: Date.now(),
    ...(payload ?? {}),
  };
}

/** `enabled: false` asks the runtime nothing, for a caller that may not need this harness. */
export function useHarnessPool(
  harness: string,
  { enabled = true }: { enabled?: boolean } = {},
): PoolRead & { reload: () => Promise<boolean> } {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = enabled && status === "connected";
  const fromCache = (name: string): Held => {
    const view = LAST_VIEW.get(name) ?? null;
    return { harness: name, view, error: null, skewMs: view ? view.now - Date.now() : 0 };
  };
  const [held, setHeld] = useState<Held>(() => fromCache(harness));
  if (held.harness !== harness) setHeld(fromCache(harness));
  const latest = useRef(new Map<string, number>());

  const reload = useCallback((): Promise<boolean> => {
    if (!connected) return Promise.resolve(false);
    const id = (latest.current.get(harness) ?? 0) + 1;
    latest.current.set(harness, id);
    return readPool(gw, harness).then(
      (view) => {
        LAST_VIEW.set(harness, view);
        if (id !== latest.current.get(harness)) return true;
        setHeld((before) => (before.harness === harness ? { harness, view, error: null, skewMs: view.now - Date.now() } : before));
        return true;
      },
      (error) => {
        if (id !== latest.current.get(harness)) return false;
        setHeld((before) =>
          before.harness === harness ? { ...before, error: error instanceof Error ? error.message : String(error) } : before,
        );
        return false;
      },
    );
  }, [gw, harness, connected]);

  useEffect(() => {
    reload();
  }, [reload]);
  useEffect(() => gw.on("cooldowns.changed", reload), [gw, reload]);
  useVisiblePolling(reload, connected, HARNESS_POOL_POLL_MS);

  const { harness: _of, ...read } = held.harness === harness ? held : fromCache(harness);
  return { ...read, reload };
}
