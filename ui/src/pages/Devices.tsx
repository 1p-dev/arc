import { useCallback, useEffect, useMemo, useState } from "react";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  MonitorSmartphone,
  RefreshCw,
  ShieldOff,
} from "lucide-react";
import { toast } from "sonner";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { useGateway } from "@/gateway/hooks";
import { loadOrCreateDeviceIdentity, clearAllDeviceTokens } from "@/gateway/device-identity";
import { createSidecarApi } from "@/gateway/sidecarApi";
import { saveConfig, defaultConfig, loadConfig, getSidecarUrl, isDirectMode } from "@/gateway/settings";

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
}

const PAGE_SIZE = 15;
const ACTIVE_WINDOW_MS = 2 * 60 * 1000;

function deviceLabel(d: PairedDevice): string {
  return d.displayName || d.platform || `Device ${d.deviceId.slice(0, 8)}`;
}

function lastUsedMs(d: PairedDevice): number {
  let m = 0;
  for (const t of Object.values(d.tokens ?? {})) {
    m = Math.max(m, t?.lastUsedAtMs ?? 0, t?.rotatedAtMs ?? 0, t?.createdAtMs ?? 0);
  }
  return m || d.approvedAtMs || d.createdAtMs || 0;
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
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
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
  const otherDevices = useMemo(
    () =>
      devices
        .filter((d) => d.deviceId !== thisDeviceId)
        .sort((a, b) => lastUsedMs(b) - lastUsedMs(a)),
    [devices, thisDeviceId],
  );

  const removeDevice = useCallback(
    async (device: PairedDevice) => {
      const roles = device.roles?.length ? device.roles : ["operator"];
      for (const role of roles) {
        await gateway.request("device.token.revoke", { deviceId: device.deviceId, role });
      }
      await gateway.request("device.pair.remove", { deviceId: device.deviceId });
      // Phase 2 cascade: also kill the device's sidecar session so it cannot mint
      // fresh bootstrap tokens and silently re-pair. Best-effort.
      try {
        const cfg = loadConfig();
        if (!isDirectMode() && cfg.sidecarToken) {
          await createSidecarApi(getSidecarUrl(), () => cfg.sidecarToken).revokeDevice(device.deviceId);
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
          await createSidecarApi(getSidecarUrl(), () => cfg.sidecarToken).logout();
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

  const revokeAllOthers = useCallback(async () => {
    const targets = otherDevices;
    if (targets.length === 0) return;
    if (
      !window.confirm(
        `Revoke ${targets.length} other device${targets.length === 1 ? "" : "s"}? They will all be signed out and removed. This device stays signed in.`,
      )
    )
      return;
    setBulkProgress({ done: 0, total: targets.length });
    let failed = 0;
    for (let i = 0; i < targets.length; i++) {
      try {
        await removeDevice(targets[i]);
      } catch {
        failed += 1;
      }
      setBulkProgress({ done: i + 1, total: targets.length });
    }
    setBulkProgress(null);
    if (failed) toast.error(`Revoked ${targets.length - failed}, ${failed} failed`);
    else toast.success(`Revoked ${targets.length} device${targets.length === 1 ? "" : "s"}`);
    setPage(0);
    await load();
  }, [otherDevices, removeDevice, load]);

  const pageCount = Math.max(1, Math.ceil(otherDevices.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = useMemo(
    () => otherDevices.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE),
    [otherDevices, safePage],
  );

  const busy = bulkProgress !== null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-bold text-foreground tracking-tight">Devices</h1>
            <p className="text-sm text-muted-foreground">
              Browsers and apps paired with this instance, each with its own revocable
              token. {devices.length > 0 ? `${devices.length} paired.` : ""}
            </p>
          </div>
          <button
            onClick={() => void load()}
            disabled={loading || busy}
            className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border text-sm text-foreground hover:bg-muted transition-colors disabled:opacity-50 shrink-0"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            Refresh
          </button>
        </div>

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
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-foreground">
                Other devices ({otherDevices.length})
              </h2>
              <button
                onClick={() => void revokeAllOthers()}
                disabled={busy}
                title="Revoke all other devices"
                className="flex items-center gap-1.5 h-8 px-2 sm:px-2.5 rounded-lg border border-destructive/40 text-xs font-medium text-destructive hover:bg-destructive/5 transition-colors disabled:opacity-50 shrink-0"
              >
                {busy ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span className="hidden sm:inline">Revoking {bulkProgress?.done}/{bulkProgress?.total}…</span>
                  </>
                ) : (
                  <>
                    <ShieldOff className="w-3.5 h-3.5" />
                    <span className="sm:hidden">Revoke all</span>
                    <span className="hidden sm:inline">Revoke all others</span>
                  </>
                )}
              </button>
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
    </div>
  );
}
