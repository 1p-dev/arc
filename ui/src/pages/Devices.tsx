import { useCallback, useEffect, useMemo, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  MonitorSmartphone,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import { toast } from "sonner";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import { loadOrCreateDeviceIdentity, clearAllDeviceTokens } from "@/gateway/device-identity";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { saveConfig, defaultConfig, loadConfig, getEasyAuthUrl, isDirectMode } from "@/gateway/settings";
import {
  INACTIVE_DEVICE_DAYS,
  isInactiveDevice,
  isRevocableOtherDevice,
  lastUsedMs,
} from "@/pages/devices-utils";

/** Per-role token summary as returned in device.pair.list (raw token redacted). */
interface DeviceTokenSummary {
  role: string;
  createdAtMs?: number;
  rotatedAtMs?: number;
  revokedAtMs?: number;
  lastUsedAtMs?: number;
}

/** Paired device from the gateway `device.pair.list` RPC (read defensively). */
interface PairedDevice {
  deviceId: string;
  displayName?: string;
  platform?: string;
  roles?: string[];
  remoteIp?: string;
  createdAtMs?: number;
  approvedAtMs?: number;
  tokens?: Record<string, DeviceTokenSummary>;
  reserved?: boolean;
}

const PAGE_SIZE = 15;
const ACTIVE_WINDOW_MS = 2 * 60 * 1000;

function deviceLabel(d: PairedDevice): string {
  if (d.reserved) return d.displayName || "Easy Internal Network";
  return d.displayName || d.platform || `Device ${d.deviceId.slice(0, 8)}`;
}

function relTime(ms?: number): string {
  if (!ms) return "never";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ms).toLocaleDateString();
}

function absTime(ms?: number): string {
  if (!ms) return "unknown";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "unknown";
  }
}

const DEVICES_ASSIST_DEF = defineAssist({
  id: "devices",
  title: "Devices",
  coverage: {
    level: "info",
    notes:
      "Pairing and revoking devices is a security action the operator manages; no agent action is " +
      "wired.",
  },
  summary:
    "The Devices page: the devices paired to this instance -- what is connected, and the controls to " +
    "pair a new one or revoke access.",
  context:
    "Pairing and revoking devices is a security action the operator owns; no agent tool does it. " +
    "Explain what a pairing is and what revoking does, and leave the action to the operator.",
  panel: {
    autoOpen: true,
    title: "Devices",
    placeholder: "Ask about paired devices…",
  },
});

export default function Devices() {
  useAssistDefinition(DEVICES_ASSIST_DEF, "page");
  const gateway = useGateway();
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{
    action: "inactive" | "all";
    done: number;
    total: number;
  } | null>(null);
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    loadOrCreateDeviceIdentity()
      .then((id) => setThisDeviceId(id.deviceId))
      .catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await gateway.request("device.pair.list");
      if (!res.ok) throw new Error(res.error?.message ?? "Could not list devices");
      const payload = (res.payload ?? {}) as { paired?: PairedDevice[] };
      const paired = Array.isArray(payload.paired) ? payload.paired : [];
      setDevices(paired);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [gateway]);

  useEffect(() => {
    void load();
  }, [load]);

  const currentDevice = useMemo(
    () => devices.find((d) => d.deviceId === thisDeviceId) ?? null,
    [devices, thisDeviceId],
  );
  const reservedDevices = useMemo(
    () => devices.filter((d) => d.reserved === true && d.deviceId !== thisDeviceId),
    [devices, thisDeviceId],
  );
  const otherDevices = useMemo(
    () =>
      devices
        .filter((d) => isRevocableOtherDevice(d, thisDeviceId))
        .sort((a, b) => lastUsedMs(b) - lastUsedMs(a)),
    [devices, thisDeviceId],
  );
  const inactiveDevices = useMemo(() => {
    const nowMs = Date.now();
    return otherDevices.filter((device) => isInactiveDevice(device, nowMs));
  }, [otherDevices]);

  const removeDevice = useCallback(
    async (device: PairedDevice) => {
      if (device.reserved) {
        throw new Error("Reserved system devices cannot be revoked");
      }
      const roles = device.roles?.length ? device.roles : ["operator"];
      for (const role of roles) {
        await gateway.request("device.token.revoke", { deviceId: device.deviceId, role });
      }
      const removeResult = await gateway.request("device.pair.remove", {
        deviceId: device.deviceId,
      });
      if (!removeResult.ok) {
        throw new Error(removeResult.error?.message ?? "Could not remove device");
      }
      // Phase 2 cascade: also kill the device's Easy auth session so it cannot mint
      // fresh bootstrap tokens and silently re-pair. Best-effort.
      try {
        const cfg = loadConfig();
        if (!isDirectMode() && cfg.sidecarToken) {
          await createEasyAuthApi(getEasyAuthUrl(), () => cfg.sidecarToken).revokeDevice(device.deviceId);
        }
      } catch {
        /* best-effort: gateway revoke already removed the pairing */
      }
    },
    [gateway],
  );

  const signOutSelf = useCallback(
    async (device: PairedDevice) => {
      // Remove the pairing while still connected (invalidates this token), then
      // do a full local sign-out and land on the login screen -- NOT a reconnect,
      // which would prompt for pairing.
      try {
        await gateway.request("device.pair.remove", { deviceId: device.deviceId });
      } catch {
        /* may already be gone */
      }
      clearAllDeviceTokens();
      try {
        if (!isDirectMode()) {
          const cfg = loadConfig();
          await createEasyAuthApi(getEasyAuthUrl(), () => cfg.sidecarToken).logout();
        }
      } catch {
        /* best-effort */
      }
      saveConfig({ ...defaultConfig });
      gateway.disconnect();
      // No per-page redirect: once disconnected + config wiped, SetupGate
      // (which wraps the whole app) renders the login form on its own.
    },
    [gateway],
  );

  const revoke = useCallback(
    async (device: PairedDevice) => {
      if (device.reserved) {
        toast.error("Reserved system devices cannot be revoked");
        return;
      }
      const isSelf = device.deviceId === thisDeviceId;
      const label = deviceLabel(device);
      const ok = window.confirm(
        isSelf
          ? `Sign out THIS browser (${label})? You will be returned to the login screen.`
          : `Revoke ${label}? It will be signed out and must log in again to reconnect.`,
      );
      if (!ok) return;
      setRevoking(device.deviceId);
      try {
        if (isSelf) {
          await signOutSelf(device);
          return;
        }
        await removeDevice(device);
        toast.success(`Revoked ${label}`);
        await load();
      } catch (e) {
        toast.error(`Revoke failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setRevoking(null);
      }
    },
    [load, removeDevice, signOutSelf, thisDeviceId],
  );

  const revokeDevices = useCallback(
    async (action: "inactive" | "all", targets: PairedDevice[], confirmation: string) => {
      if (targets.length === 0) return;
      if (!window.confirm(confirmation)) return;
      setBulkProgress({ action, done: 0, total: targets.length });
      let failed = 0;
      for (let i = 0; i < targets.length; i++) {
        try {
          await removeDevice(targets[i]);
        } catch {
          failed += 1;
        }
        setBulkProgress({ action, done: i + 1, total: targets.length });
      }
      setBulkProgress(null);
      if (failed) toast.error(`Revoked ${targets.length - failed}, ${failed} failed`);
      else toast.success(`Revoked ${targets.length} device${targets.length === 1 ? "" : "s"}`);
      setPage(0);
      await load();
    },
    [load, removeDevice],
  );

  const revokeInactive = useCallback(async () => {
    const count = inactiveDevices.length;
    await revokeDevices(
      "inactive",
      inactiveDevices,
      `Revoke ${count} device${count === 1 ? "" : "s"} not used in the last ${INACTIVE_DEVICE_DAYS} days? They will be signed out and removed. This device stays signed in.`,
    );
  }, [inactiveDevices, revokeDevices]);

  const revokeAllOthers = useCallback(async () => {
    const count = otherDevices.length;
    await revokeDevices(
      "all",
      otherDevices,
      `Revoke ${count} other device${count === 1 ? "" : "s"}? They will all be signed out and removed. This device stays signed in.`,
    );
  }, [otherDevices, revokeDevices]);

  const pageCount = Math.max(1, Math.ceil(otherDevices.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = useMemo(
    () => otherDevices.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE),
    [otherDevices, safePage],
  );

  const busy = bulkProgress !== null;
  const bulkActionsDisabled = busy || revoking !== null || thisDeviceId === null;

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={MonitorSmartphone}
          title="Devices"
          titleAction={(
            <AssistExplainButton
              prompt="Explain devices in Easy: what pairing a device does, what a paired device can reach, and what revoking one stops."
              title="Ask Easy Support about devices"
            />
          )}
          description={`Devices paired with this instance, including protected system connections.${
            devices.length > 0 ? ` ${devices.length} paired.` : ""
          }`}
          actions={(
            <button
              onClick={() => void load()}
              disabled={loading || busy}
              className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border text-sm text-foreground hover:bg-muted transition-colors disabled:opacity-50 shrink-0"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              Refresh
            </button>
          )}
        />
      )}
    >
      <div className="space-y-4">

        {error && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            {error}
          </div>
        )}

        {/* This device — pinned at top, clearly marked. On mobile the
            two status badges drop to a second line under the device name
            so the name itself doesn't get squeezed to "Goo…", and the
            Sign-out button becomes icon-only with the label hidden. */}
        {currentDevice && (
          <div className="rounded-xl border-2 border-primary/40 bg-primary/[0.04] p-3 sm:p-4">
            <div className="flex items-center gap-2.5 sm:gap-3">
              <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                <MonitorSmartphone className="w-5 h-5 text-primary" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">
                    {deviceLabel(currentDevice)}
                  </span>
                  <span className="text-[10px] font-semibold px-1.5 py-px rounded bg-primary text-primary-foreground shrink-0">
                    THIS DEVICE
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-px rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 shrink-0">
                    Active now
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground truncate">
                  <span title={absTime(currentDevice.createdAtMs ?? currentDevice.approvedAtMs)}>
                    Added {relTime(currentDevice.createdAtMs ?? currentDevice.approvedAtMs)}
                  </span>
                  {" · this session"}
                </div>
              </div>
              <button
                onClick={() => void revoke(currentDevice)}
                disabled={revoking === currentDevice.deviceId || busy}
                title="Sign out this browser"
                className="flex items-center gap-1.5 h-8 px-2 sm:px-2.5 rounded-md border border-destructive/40 text-xs text-destructive hover:bg-destructive/5 transition-colors disabled:opacity-50 shrink-0"
              >
                {revoking === currentDevice.deviceId ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ShieldOff className="w-3.5 h-3.5" />
                )}
                <span className="hidden sm:inline">Sign out</span>
              </button>
            </div>
          </div>
        )}

        {reservedDevices.map((device) => (
          <div
            key={device.deviceId}
            className="rounded-xl border-2 border-border bg-muted/30 p-3 sm:p-4"
          >
            <div className="flex items-center gap-2.5 sm:gap-3">
              <div className="w-9 h-9 rounded-lg bg-muted flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5 text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">
                    {deviceLabel(device)}
                  </span>
                  <span className="text-[10px] font-semibold px-1.5 py-px rounded bg-muted-foreground text-background shrink-0">
                    SYSTEM DEVICE
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-px rounded bg-primary/10 text-primary shrink-0">
                    Reserved
                  </span>
                </div>
                <div className="text-xs text-muted-foreground">
                  Coordinator and local gateway operations · Cannot be revoked
                </div>
              </div>
            </div>
          </div>
        ))}

        {loading && devices.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground p-6">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading devices…
          </div>
        ) : otherDevices.length === 0 ? (
          !loading && (
            <div className="rounded-lg border border-border p-6 text-sm text-muted-foreground text-center">
              No other devices.
            </div>
          )
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h2 className="text-sm font-semibold text-foreground">
                Other devices ({otherDevices.length})
              </h2>
              <div className="flex items-center gap-2 ml-auto">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void revokeInactive()}
                  disabled={bulkActionsDisabled || inactiveDevices.length === 0}
                  title={`Revoke devices not used in the last ${INACTIVE_DEVICE_DAYS} days`}
                  className="h-8 px-2 sm:px-2.5 rounded-lg border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive"
                >
                  {bulkProgress?.action === "inactive" ? (
                    <>
                      <Loader2 className="animate-spin" />
                      <span className="hidden sm:inline">
                        Revoking {bulkProgress.done}/{bulkProgress.total}…
                      </span>
                    </>
                  ) : (
                    <>
                      <ShieldOff />
                      <span>Inactive 30d ({inactiveDevices.length})</span>
                    </>
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void revokeAllOthers()}
                  disabled={bulkActionsDisabled}
                  title="Revoke all other devices"
                  className="h-8 px-2 sm:px-2.5 rounded-lg border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive"
                >
                  {bulkProgress?.action === "all" ? (
                    <>
                      <Loader2 className="animate-spin" />
                      <span className="hidden sm:inline">
                        Revoking {bulkProgress.done}/{bulkProgress.total}…
                      </span>
                    </>
                  ) : (
                    <>
                      <ShieldOff />
                      <span className="sm:hidden">All</span>
                      <span className="hidden sm:inline">All others</span>
                    </>
                  )}
                </Button>
              </div>
            </div>

            <ul className="divide-y divide-border rounded-lg border border-border overflow-hidden">
              {pageItems.map((d) => {
                const used = lastUsedMs(d);
                const active = used > 0 && Date.now() - used < ACTIVE_WINDOW_MS;
                // Right-click mirrors the inline Revoke button (which stays,
                // carrying the spinner) with the same busy guards + confirm.
                const rowActions: RowAction[] = [
                  {
                    key: "revoke",
                    label: "Revoke",
                    icon: ShieldOff,
                    destructive: true,
                    disabled: revoking === d.deviceId || busy,
                    onSelect: () => void revoke(d),
                  },
                ];
                return (
                  <RowActionsContextMenu key={d.deviceId} items={rowActions}>
                  <li className="flex items-center gap-3 px-3 py-2 bg-card">
                    <MonitorSmartphone className="w-4 h-4 text-muted-foreground shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-foreground truncate">
                          {deviceLabel(d)}
                        </span>
                        {active && (
                          <span className="text-[10px] font-medium px-1.5 py-px rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 shrink-0">
                            Active now
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        <span title={absTime(d.createdAtMs ?? d.approvedAtMs)}>
                          Added {relTime(d.createdAtMs ?? d.approvedAtMs)}
                        </span>
                        {" · "}
                        <span title={absTime(used)}>Last used {relTime(used)}</span>
                      </div>
                    </div>
                    <button
                      onClick={() => void revoke(d)}
                      disabled={revoking === d.deviceId || busy}
                      title="Revoke this device"
                      className="flex items-center gap-1.5 h-7 px-2 sm:px-2.5 rounded-md border border-destructive/40 text-xs text-destructive hover:bg-destructive/5 transition-colors disabled:opacity-50 shrink-0"
                    >
                      {revoking === d.deviceId ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ShieldOff className="w-3.5 h-3.5" />
                      )}
                      <span className="hidden sm:inline">Revoke</span>
                    </button>
                  </li>
                  </RowActionsContextMenu>
                );
              })}
            </ul>

            {pageCount > 1 && (
              <div className="flex items-center justify-between text-sm text-muted-foreground">
                <span>
                  {safePage * PAGE_SIZE + 1}–{Math.min((safePage + 1) * PAGE_SIZE, otherDevices.length)} of{" "}
                  {otherDevices.length}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    disabled={safePage === 0 || busy}
                    className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
                  >
                    <ChevronLeft className="w-4 h-4" /> Prev
                  </button>
                  <span className="px-2 tabular-nums">
                    {safePage + 1} / {pageCount}
                  </span>
                  <button
                    onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                    disabled={safePage >= pageCount - 1 || busy}
                    className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
                  >
                    Next <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </PageShell>
  );
}