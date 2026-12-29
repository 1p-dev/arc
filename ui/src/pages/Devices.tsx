import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Lock,
  MonitorSmartphone,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  RowActionsContextMenu,
  RowActionsDropdown,
  type RowAction,
} from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useGateway } from "@/gateway/hooks";
import { loadOrCreateDeviceIdentity, clearAllDeviceTokens } from "@/gateway/device-identity";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { saveConfig, defaultConfig, loadConfig, getPlayerOneAuthUrl, isDirectMode } from "@/gateway/settings";
import { endSessionUrlFrom, leaveForEndSession } from "@/lib/platform-sign-in";
import {
  STALE_DEVICE_DAYS,
  isRevocableOtherDevice,
  isStaleDevice,
  lastUsedMs,
  staleNote,
} from "@/pages/devices-utils";
import { Notice, NoticeText } from "@/components/ui/notice";

/** Per-role token summary as returned in device.pair.list (raw token redacted). */
interface DeviceTokenSummary {
  role: string;
  createdAtMs?: number;
  rotatedAtMs?: number;
  revokedAtMs?: number;
  lastUsedAtMs?: number;
}

/** Paired device from the runtime `device.pair.list` RPC (read defensively). */
interface PairedDevice {
  deviceId: string;
  displayName?: string;
  /**
   * The device's name here: the operator's own, or the numbered one the
   * runtime gave a device whose name another paired device already shows
   * ("Brave on Windows (2)"). When set it wins over the machine's own name.
   */
  label?: string;
  platform?: string;
  hardware?: string;
  machineId?: string;
  roles?: string[];
  remoteIp?: string;
  createdAtMs?: number;
  approvedAtMs?: number;
  lastConnectedAtMs?: number;
  lastDisconnectedAtMs?: number;
  connected?: boolean;
  stale?: boolean;
  pushStatus?: "ready" | "not-configured";
  tokens?: Record<string, DeviceTokenSummary>;
  reserved?: boolean;
}

/** A device asking to pair, from the `pending` half of `device.pair.list`. */
interface PendingDevice {
  requestId: string;
  deviceId?: string;
  displayName?: string;
  platform?: string;
  hardware?: string;
  machineId?: string;
  /** Paired device ids on the same machine -- this is a reinstall, not a new computer. */
  sameMachineAs?: string[];
  sameMachineAsNames?: string[];
  ts?: number;
}

interface PhoneControlStatus {
  armed: true;
  group?: "camera" | "screen" | "writes" | "all";
  armedAtMs: number;
  expiresAtMs: number | null;
  armedCommands: string[];
}

interface StoredThreadBinding {
  channel: "telegram" | "discord" | "matrix";
  accountId: string;
  conversationId: string;
  targetSessionKey: string;
  targetKind: "subagent" | "acp";
  boundBy?: string;
  boundAt: number;
  isOwnerBound: boolean;
  isKnownNonOwner?: boolean;
  targetsMain: boolean;
  indefinite: boolean;
}

interface SessionExecOverride {
  agentId: string;
  sessionKey: string;
  execHost?: string;
  execSecurity?: string;
  execAsk?: string;
  execNode?: string;
  loosened: boolean;
  updatedAt?: number;
}

const PAGE_SIZE = 15;
const ACTIVE_WINDOW_MS = 2 * 60 * 1000;
/** The page has no event feed, so it re-reads the list on this beat while open. */
const REFRESH_INTERVAL_MS = 15_000;

const FORGET_EXPLANATION =
  "This computer can pair again with the same identity; use this for housekeeping.";
const REVOKE_EXPLANATION =
  "Bans this device identity for good; use this if the computer is lost or not yours.";

/** The name to show: the operator's own label wins over the machine's. */
function deviceName(d: PairedDevice): string {
  const label = d.label?.trim();
  if (label) return label;
  if (d.reserved) return d.displayName || "Player One Internal Network";
  return d.displayName || d.platform || `Device ${d.deviceId.slice(0, 8)}`;
}

function pendingName(p: PendingDevice): string {
  return p.displayName || p.platform || `Device ${(p.deviceId ?? p.requestId).slice(0, 8)}`;
}

function formatNames(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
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

function joinPlainList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function describePhoneAbilities(commands: string[]): string {
  const set = new Set(commands.map((c) => c.trim().toLowerCase()).filter(Boolean));
  const parts: string[] = [];

  const hasSnap = set.has("camera.snap");
  const hasClip = set.has("camera.clip");
  if (hasSnap && hasClip) parts.push("take photos and videos");
  else if (hasSnap) parts.push("take photos");
  else if (hasClip) parts.push("record videos");

  if (set.has("screen.record")) parts.push("record the screen");

  const adds: string[] = [];
  if (set.has("calendar.add")) adds.push("calendar entries");
  if (set.has("contacts.add")) adds.push("contacts");
  if (set.has("reminders.add")) adds.push("reminders");
  if (adds.length > 0) parts.push(`add ${joinPlainList(adds)}`);

  if (set.has("sms.send")) parts.push("send texts");

  if (parts.length === 0) {
    return "Extra phone actions are temporarily unlocked.";
  }
  const joined =
    parts.length === 1
      ? parts[0]
      : parts.some((p) => p.includes(" and "))
        ? `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`
        : joinPlainList(parts);
  return `Your phone can currently ${joined}.`;
}

function channelDisplayName(channel: string): string {
  switch (channel.trim().toLowerCase()) {
    case "telegram":
      return "Telegram";
    case "discord":
      return "Discord";
    case "matrix":
      return "Matrix";
    case "slack":
      return "Slack";
    case "whatsapp":
      return "WhatsApp";
    case "signal":
      return "Signal";
    default:
      return channel.charAt(0).toUpperCase() + channel.slice(1);
  }
}

function describeChannelConversation(channel: StoredThreadBinding["channel"], conversationId: string): string {
  const app = channelDisplayName(channel);
  const trimmed = conversationId.trim();
  const topicMatch = /^([^:]+):topic:(.+)$/i.exec(trimmed);
  if (channel === "telegram" && topicMatch) {
    return `${app} topic #${topicMatch[2]}`;
  }
  if (channel === "discord") {
    return `${app} thread (${trimmed})`;
  }
  if (channel === "matrix") {
    return `${app} thread`;
  }
  return `${app} conversation (${trimmed})`;
}

function describeSessionTarget(
  sessionKey: string,
  agentNames: Record<string, string>,
  sessionTitles: Record<string, string>,
): string {
  const title = sessionTitles[sessionKey]?.trim();
  if (title) return title;
  const parts = sessionKey.split(":");
  if (parts[0] === "agent" && parts[1]) {
    const agentId = parts[1];
    const agentLabel = agentNames[agentId] || (agentId === "main" ? "Main agent" : agentId);
    const rest = parts.slice(2);
    if (rest.length === 1 && rest[0] === "main") {
      return `${agentLabel} main chat`;
    }
    if (rest[0] === "subagent") {
      return `${agentLabel} background task`;
    }
    if (rest[0] === "acp") {
      return `${agentLabel} coding chat`;
    }
    if (rest.length >= 2) {
      const app = channelDisplayName(rest[0]);
      if (rest.includes("direct") || rest.includes("dm")) {
        return `${app} direct chat (${agentLabel})`;
      }
      if (rest.includes("group") || rest.includes("channel")) {
        return `${app} group chat (${agentLabel})`;
      }
      return `${app} chat (${agentLabel})`;
    }
    return `${agentLabel} chat`;
  }
  return "Chat";
}

function describeExecPermission(override: SessionExecOverride): string {
  const where =
    override.execHost === "gateway"
      ? "on this computer"
      : override.execHost === "node" || override.execNode
        ? "on a paired device"
        : override.execHost === "sandbox"
          ? "in the sandbox"
          : "";
  if (override.execAsk === "off" || override.execSecurity === "full") {
    return where ? `Can run commands without asking ${where}` : "Can run commands without asking";
  }
  if (override.execSecurity === "allowlist") {
    return where ? `Can run allow-listed commands ${where}` : "Can run allow-listed commands";
  }
  if (where) {
    return `Runs commands ${where}`;
  }
  return "Has custom command permissions";
}

const DEVICES_ASSIST_DEF = defineAssist({
  id: "devices",
  title: "Devices",
  coverage: {
    level: "partial",
    notes:
      "Approving and revoking a device, signing a phone in with a QR code, and anything about a browser " +
      "someone only signed in from, are the operator's. An agent can list, rename and forget the Sidekick " +
      "computers and browsers with the `oc_nodes` tool.",
  },
  summary:
    "The Devices page: the devices paired to this installation -- what is connected, which ones are " +
    "waiting to be approved, and the controls to rename, forget or revoke one. Sign in a phone opens a " +
    "QR code the Sidekick phone app scans; the phone signs in only after the person approves it there.",
  context:
    "Approving a pairing, forgetting a device and revoking one are security actions the operator " +
    "owns; no agent tool does them. Explain what a pairing is, that forgetting lets the same " +
    "computer pair again while revoking bans it for good, and leave the action to the operator.",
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
  const [pending, setPending] = useState<PendingDevice[]>([]);
  const [phoneControl, setPhoneControl] = useState<PhoneControlStatus | null>(null);
  const [storedBindings, setStoredBindings] = useState<StoredThreadBinding[]>([]);
  const [execOverrides, setExecOverrides] = useState<SessionExecOverride[]>([]);
  const [agentNames, setAgentNames] = useState<Record<string, string>>({});
  const [sessionTitles, setSessionTitles] = useState<Record<string, string>>({});
  const [lockingPhone, setLockingPhone] = useState(false);
  const [unbindingKey, setUnbindingKey] = useState<string | null>(null);
  const [resettingExecKey, setResettingExecKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [forgettingStale, setForgettingStale] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{
    action: "all";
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

  const load = useCallback(
    async (options?: { quiet?: boolean }) => {
      if (!options?.quiet) setLoading(true);
      setError(null);
      try {
        const res = await gateway.request("device.pair.list");
        if (!res.ok) throw new Error(res.error?.message ?? "Could not list devices");
        const payload = (res.payload ?? {}) as {
          paired?: PairedDevice[];
          pending?: PendingDevice[];
          phoneControl?: PhoneControlStatus;
        };
        setDevices(Array.isArray(payload.paired) ? payload.paired : []);
        setPending(Array.isArray(payload.pending) ? payload.pending : []);
        setPhoneControl(payload.phoneControl?.armed ? payload.phoneControl : null);

        // Fetch persisted channel bindings and loosened session exec overrides
        // defensively so older gateways or non-admin callers never break this page.
        const [bindingsRes, overridesRes] = await Promise.all([
          gateway.request("sessions.bindings.list").catch(() => null),
          gateway.request("sessions.execOverrides.list").catch(() => null),
        ]);
        const nextBindings = bindingsRes?.ok
          ? ((bindingsRes.payload as { bindings?: StoredThreadBinding[] } | undefined)?.bindings ?? [])
          : [];
        const nextOverrides = overridesRes?.ok
          ? ((overridesRes.payload as { overrides?: SessionExecOverride[] } | undefined)?.overrides ?? []).filter(
              (row) => row.loosened,
            )
          : [];
        setStoredBindings(Array.isArray(nextBindings) ? nextBindings : []);
        setExecOverrides(Array.isArray(nextOverrides) ? nextOverrides : []);

        // Enrich linked chats and loosened sessions with friendly agent names and chat titles.
        if (nextBindings.length > 0 || nextOverrides.length > 0) {
          const keys = [
            ...new Set([
              ...nextBindings.map((b) => b.targetSessionKey),
              ...nextOverrides.map((o) => o.sessionKey),
            ].filter(Boolean)),
          ];
          const [agentsRes, sessionsRes] = await Promise.all([
            gateway.request("agents.list", {}).catch(() => null),
            keys.length > 0
              ? gateway.request("sessions.list", { keys, limit: keys.length }).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (agentsRes?.ok) {
            const rows = (
              agentsRes.payload as {
                agents?: Array<{ id?: string; name?: string; identity?: { name?: string } }>;
              } | undefined
            )?.agents;
            if (Array.isArray(rows)) {
              const map: Record<string, string> = {};
              for (const row of rows) {
                const id = row.id?.trim();
                const name = row.name?.trim() || row.identity?.name?.trim();
                if (id && name) map[id] = name;
              }
              setAgentNames(map);
            }
          }
          if (sessionsRes?.ok) {
            const rows = (
              sessionsRes.payload as {
                sessions?: Array<{ key?: string; title?: string; label?: string; displayName?: string }>;
              } | undefined
            )?.sessions;
            if (Array.isArray(rows)) {
              const map: Record<string, string> = {};
              for (const row of rows) {
                const key = row.key?.trim();
                const title = row.title?.trim() || row.label?.trim() || row.displayName?.trim();
                if (key && title && title !== key) map[key] = title;
              }
              setSessionTitles(map);
            }
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!options?.quiet) setLoading(false);
      }
    },
    [gateway],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // A device asking to pair should appear without the operator reloading the
  // page. There is no gateway event feed here, so re-read on a modest beat
  // while the tab is visible.
  useVisiblePolling(() => {
    void load({ quiet: true });
  }, true, REFRESH_INTERVAL_MS);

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
  const staleDevices = useMemo(() => {
    const nowMs = Date.now();
    return otherDevices.filter((device) => isStaleDevice(device, nowMs));
  }, [otherDevices]);

  const forgetDevice = useCallback(
    async (device: PairedDevice) => {
      const res = await gateway.request("device.pair.forget", { deviceId: device.deviceId });
      if (!res.ok) throw new Error(res.error?.message ?? "Could not forget device");
    },
    [gateway],
  );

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
      // Phase 2 cascade: also kill the device's Player One auth session so it cannot mint
      // fresh bootstrap tokens and silently re-pair. Best-effort.
      try {
        const cfg = loadConfig();
        if (!isDirectMode() && cfg.sidecarToken) {
          await createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => cfg.sidecarToken).revokeDevice(device.deviceId);
        }
      } catch {
        /* best-effort: runtime revoke already removed the pairing */
      }
    },
    [gateway],
  );

  const signOutSelf = useCallback(
    async (device: PairedDevice) => {
      // Drop the pairing while still connected (invalidates this token), then
      // do a full local sign-out and land on the login screen -- NOT a reconnect,
      // which would prompt for pairing. Signing yourself out is housekeeping, so
      // it forgets rather than revokes: this browser can pair again.
      try {
        await gateway.request("device.pair.forget", { deviceId: device.deviceId });
      } catch {
        /* may already be gone */
      }
      clearAllDeviceTokens();
      let endSessionUrl: string | null = null;
      try {
        if (!isDirectMode()) {
          const cfg = loadConfig();
          endSessionUrl = endSessionUrlFrom(
            await createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => cfg.sidecarToken).logout(),
          );
        }
      } catch {
        /* best-effort */
      }
      // No per-page redirect: once disconnected + config wiped, SetupGate
      // (which wraps the whole app) renders the login form on its own. The
      // one exception is a platform-backed session, which the runtime says
      // to end at the auth server too; that is a top-level leave, not a route,
      // and it starts before the clear, so the login page the clear brings up
      // finds it under way and does not leave for a sign-in over it (#68).
      if (endSessionUrl) leaveForEndSession(endSessionUrl);
      saveConfig({ ...defaultConfig });
      gateway.disconnect();
    },
    [gateway],
  );

  const forget = useCallback(
    async (device: PairedDevice) => {
      const name = deviceName(device);
      if (!window.confirm(`Forget ${name}?\n\n${FORGET_EXPLANATION}`)) return;
      setRevoking(device.deviceId);
      try {
        await forgetDevice(device);
        toast.success(`Forgot ${name}`);
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Forget failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setRevoking(null);
      }
    },
    [forgetDevice, load],
  );

  const revoke = useCallback(
    async (device: PairedDevice) => {
      if (device.reserved) {
        toast.error("Reserved system devices cannot be revoked");
        return;
      }
      const isSelf = device.deviceId === thisDeviceId;
      const name = deviceName(device);
      const ok = window.confirm(
        isSelf
          ? `Sign out THIS browser (${name})? You will be returned to the login screen.`
          : `Revoke ${name}?\n\n${REVOKE_EXPLANATION}`,
      );
      if (!ok) return;
      setRevoking(device.deviceId);
      try {
        if (isSelf) {
          await signOutSelf(device);
          return;
        }
        await removeDevice(device);
        toast.success(`Revoked ${name}`);
        await load();
      } catch (e) {
        toast.error(`Revoke failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setRevoking(null);
      }
    },
    [load, removeDevice, signOutSelf, thisDeviceId],
  );

  const forgetStale = useCallback(async () => {
    const count = staleDevices.length;
    if (count === 0) return;
    const ok = window.confirm(
      `Forget ${count} stale device${count === 1 ? "" : "s"}?\n\n` +
        `They are not connected and have not been seen for ${STALE_DEVICE_DAYS} days. ` +
        "Each can pair again with the same identity.",
    );
    if (!ok) return;
    setForgettingStale(true);
    try {
      const res = await gateway.request("device.pair.forgetStale", {});
      if (!res.ok) throw new Error(res.error?.message ?? "Could not forget stale devices");
      const forgotten = (res.payload as { forgotten?: string[] } | undefined)?.forgotten ?? [];
      toast.success(`Forgot ${forgotten.length} stale device${forgotten.length === 1 ? "" : "s"}`);
      setPage(0);
      await load({ quiet: true });
    } catch (e) {
      toast.error(`Forget stale failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setForgettingStale(false);
    }
  }, [gateway, load, staleDevices]);

  const revokeAllOthers = useCallback(async () => {
    const targets = otherDevices;
    const count = targets.length;
    if (count === 0) return;
    const ok = window.confirm(
      `Revoke ${count} other device${count === 1 ? "" : "s"}?\n\n${REVOKE_EXPLANATION} ` +
        "This device stays signed in.",
    );
    if (!ok) return;
    setBulkProgress({ action: "all", done: 0, total: count });
    let failed = 0;
    for (let i = 0; i < count; i++) {
      try {
        await removeDevice(targets[i]);
      } catch {
        failed += 1;
      }
      setBulkProgress({ action: "all", done: i + 1, total: count });
    }
    setBulkProgress(null);
    if (failed) toast.error(`Revoked ${count - failed}, ${failed} failed`);
    else toast.success(`Revoked ${count} device${count === 1 ? "" : "s"}`);
    setPage(0);
    await load();
  }, [load, otherDevices, removeDevice]);

  const approve = useCallback(
    async (request: PendingDevice, replace?: boolean) => {
      const name = pendingName(request);
      setDeciding(request.requestId);
      try {
        const res = await gateway.request("device.pair.approve", {
          requestId: request.requestId,
          ...(replace === undefined ? {} : { replace }),
        });
        if (!res.ok) throw new Error(res.error?.message ?? "Could not approve this device");
        const replaced = (res.payload as { replaced?: string[] } | undefined)?.replaced ?? [];
        toast.success(
          replaced.length > 0
            ? `Approved ${name}, replacing ${replaced.length} old pairing${replaced.length === 1 ? "" : "s"}`
            : `Approved ${name}`,
        );
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Approve failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setDeciding(null);
      }
    },
    [gateway, load],
  );

  const reject = useCallback(
    async (request: PendingDevice) => {
      const name = pendingName(request);
      if (!window.confirm(`Reject ${name}? It will not be paired.`)) return;
      setDeciding(request.requestId);
      try {
        const res = await gateway.request("device.pair.reject", { requestId: request.requestId });
        if (!res.ok) throw new Error(res.error?.message ?? "Could not reject this device");
        toast.success(`Rejected ${name}`);
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Reject failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setDeciding(null);
      }
    },
    [gateway, load],
  );

  const startRename = useCallback((device: PairedDevice) => {
    setRenameDraft(device.label?.trim() ?? "");
    setRenamingId(device.deviceId);
  }, []);

  const submitRename = useCallback(
    async (device: PairedDevice) => {
      const label = renameDraft.trim();
      setRenamingId(null);
      if (label === (device.label?.trim() ?? "")) return;
      try {
        const res = await gateway.request("device.pair.rename", {
          deviceId: device.deviceId,
          label,
        });
        if (!res.ok) throw new Error(res.error?.message ?? "Could not rename device");
        // A cleared name can come back numbered when another device shows the
        // machine's own name, so say the name the device now has.
        const named = (res.payload as { label?: string } | undefined)?.label;
        toast.success(named ? `Renamed to ${named}` : "Name cleared");
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Rename failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [gateway, load, renameDraft],
  );

  const lockPhoneControls = useCallback(async () => {
    setLockingPhone(true);
    try {
      const res = await gateway.request("device.phoneControl.lock", {});
      if (!res.ok) throw new Error(res.error?.message ?? "Could not lock phone controls");
      toast.success("Phone controls locked");
      await load({ quiet: true });
    } catch (e) {
      toast.error(`Lock failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLockingPhone(false);
    }
  }, [gateway, load]);

  const unbindChannelBinding = useCallback(
    async (binding: StoredThreadBinding) => {
      const key = `${binding.channel}:${binding.accountId}:${binding.conversationId}`;
      setUnbindingKey(key);
      try {
        const res = await gateway.request("sessions.bindings.unbind", {
          channel: binding.channel,
          accountId: binding.accountId,
          conversationId: binding.conversationId,
        });
        if (!res.ok) throw new Error(res.error?.message ?? "Could not unlink conversation");
        toast.success(`Unlinked ${describeChannelConversation(binding.channel, binding.conversationId)}`);
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Unlink failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setUnbindingKey(null);
      }
    },
    [gateway, load],
  );

  const resetExecOverride = useCallback(
    async (override: SessionExecOverride) => {
      setResettingExecKey(override.sessionKey);
      try {
        const res = await gateway.request("sessions.patch", {
          key: override.sessionKey,
          execHost: null,
          execSecurity: null,
          execAsk: null,
          execNode: null,
        });
        if (!res.ok) throw new Error(res.error?.message ?? "Could not reset command permissions");
        toast.success(
          `Restored default command permissions for ${describeSessionTarget(override.sessionKey, agentNames, sessionTitles)}`,
        );
        await load({ quiet: true });
      } catch (e) {
        toast.error(`Reset failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setResettingExecKey(null);
      }
    },
    [agentNames, gateway, load, sessionTitles],
  );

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
              prompt="Explain devices in Arc: what pairing a device does, what a paired device can reach, and the difference between forgetting one and revoking it."
              title="Help with devices"
            />
          )}
          description={`Devices paired with this installation, including protected system connections.${
            devices.length > 0 ? ` ${devices.length} paired.` : ""
          }`}
          actions={(
            <div className="flex items-center gap-2">
              <Link
                to="/connect-phone"
                className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border text-sm text-foreground hover:bg-muted transition-colors shrink-0"
              >
                <Smartphone className="w-4 h-4" />
                Sign in a phone
              </Link>
              <button
                onClick={() => void load()}
                disabled={loading || busy}
                className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border text-sm text-foreground hover:bg-muted transition-colors disabled:opacity-50 shrink-0"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                Refresh
              </button>
            </div>
          )}
        />
      )}
    >
      <div className="space-y-4">

        {error && (
          <Notice tone="danger" accent>
            <NoticeText>{error}</NoticeText>
          </Notice>
        )}

        {phoneControl?.armed && (
          <Notice tone="warning" accent className="space-y-2">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="space-y-1 min-w-0">
                <h2 className="text-sm font-semibold text-foreground">
                  Phone controls are unlocked
                </h2>
                <NoticeText>
                  {`${describePhoneAbilities(phoneControl.armedCommands)} `}
                  {phoneControl.expiresAtMs
                    ? `Locks automatically at ${absTime(phoneControl.expiresAtMs)}.`
                    : "Locks automatically within 24 hours."}
                </NoticeText>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs shrink-0"
                disabled={lockingPhone || busy}
                onClick={() => void lockPhoneControls()}
              >
                {lockingPhone ? <Loader2 className="animate-spin" /> : <Lock />}
                Lock phone controls
              </Button>
            </div>
          </Notice>
        )}

        {/* Pending requests — top of the page, and only while there are any.
            A request from a machine we already know is a reinstall, so the
            first offer is to replace the old pairing rather than add a
            duplicate row. */}
        {pending.length > 0 && (
          <Notice tone="warning" accent className="space-y-3">
            <h2 className="text-sm font-semibold text-foreground">
              Pending requests ({pending.length})
            </h2>
            <ul className="divide-y divide-[hsl(var(--divider))]">
              {pending.map((p) => {
                const name = pendingName(p);
                const sameMachine = (p.sameMachineAs ?? []).length > 0;
                const knownAs = formatNames(p.sameMachineAsNames ?? []);
                const detail = [p.platform, p.hardware].filter(Boolean).join(" · ");
                const busyRequest = deciding === p.requestId;
                return (
                  <li key={p.requestId} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <MonitorSmartphone className="w-4 h-4 text-muted-foreground shrink-0" />
                      <span className="text-sm font-medium text-foreground truncate">{name}</span>
                      <span className="text-[11px] text-muted-foreground" title={absTime(p.ts)}>
                        asked {relTime(p.ts)}
                      </span>
                    </div>
                    {detail && (
                      <div className="text-[11px] text-muted-foreground mt-0.5">{detail}</div>
                    )}
                    {sameMachine && (
                      <div className="text-[11px] text-muted-foreground mt-0.5">
                        {knownAs
                          ? `Same machine as ${knownAs}, new install`
                          : "Same machine as a device you already have, new install"}
                      </div>
                    )}
                    <div className="flex items-center gap-2 flex-wrap mt-2">
                      {sameMachine ? (
                        <>
                          <Button
                            size="sm"
                            className="h-8 text-xs"
                            disabled={busyRequest}
                            onClick={() => void approve(p, true)}
                          >
                            {busyRequest ? <Loader2 className="animate-spin" /> : <Check />}
                            Approve and replace {knownAs || "the old pairing"}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs"
                            disabled={busyRequest}
                            onClick={() => void approve(p, false)}
                          >
                            Approve as a new device
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          className="h-8 text-xs"
                          disabled={busyRequest}
                          onClick={() => void approve(p)}
                        >
                          {busyRequest ? <Loader2 className="animate-spin" /> : <Check />}
                          Approve
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive"
                        disabled={busyRequest}
                        onClick={() => void reject(p)}
                      >
                        <X />
                        Reject
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Notice>
        )}

        {/* This device — pinned at top, clearly marked. On mobile the
            two status badges drop to a second line under the device name
            so the name itself doesn't get squeezed to "Goo…", and the
            Sign-out button becomes icon-only with the label hidden. */}
        {currentDevice && (
          <div className="rounded-xl shadow-surface bg-[color-mix(in_srgb,hsl(var(--primary))_6%,hsl(var(--card)))] p-3 sm:p-4">
            <div className="flex items-center gap-2.5 sm:gap-3">
              <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                <MonitorSmartphone className="w-5 h-5 text-primary" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">
                    {deviceName(currentDevice)}
                  </span>
                  <span className="text-[10px] font-semibold px-1.5 py-px rounded bg-primary text-primary-foreground shrink-0">
                    THIS DEVICE
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-px rounded bg-emerald-500/10 text-[hsl(var(--tone-success-fg))] shrink-0">
                    Connected
                  </span>
                  {currentDevice.pushStatus === "not-configured" && (
                    <span
                      title="This installation has no push provider or relay configured for this device"
                      className="text-[10px] font-medium px-1.5 py-px rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 shrink-0"
                    >
                      push not set up on this installation
                    </span>
                  )}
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
            className="rounded-xl shadow-surface bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-3 sm:p-4"
          >
            <div className="flex items-center gap-2.5 sm:gap-3">
              <div className="w-9 h-9 rounded-lg bg-muted flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5 text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">
                    {deviceName(device)}
                  </span>
                  <span className="text-[10px] font-semibold px-1.5 py-px rounded bg-muted-foreground text-background shrink-0">
                    SYSTEM DEVICE
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-px rounded bg-primary/10 text-primary shrink-0">
                    Reserved
                  </span>
                </div>
                <div className="text-xs text-muted-foreground">
                  Coordinator and local runtime operations · Cannot be revoked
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
            <div className="rounded-lg bg-card shadow-surface p-6 text-sm text-muted-foreground text-center">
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
                  onClick={() => void forgetStale()}
                  disabled={bulkActionsDisabled || forgettingStale || staleDevices.length === 0}
                  title={`Forget devices not seen for ${STALE_DEVICE_DAYS} days. ${FORGET_EXPLANATION}`}
                  className="h-8 px-2 sm:px-2.5 rounded-lg text-xs"
                >
                  {forgettingStale ? <Loader2 className="animate-spin" /> : <Trash2 />}
                  <span className="sm:hidden">Stale ({staleDevices.length})</span>
                  <span className="hidden sm:inline">
                    Forget stale devices ({staleDevices.length})
                  </span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void revokeAllOthers()}
                  disabled={bulkActionsDisabled}
                  title={`Revoke all other devices. ${REVOKE_EXPLANATION}`}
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
                      <span className="sm:hidden">Revoke all</span>
                      <span className="hidden sm:inline">Revoke all others</span>
                    </>
                  )}
                </Button>
              </div>
            </div>

            <ul className="divide-y divide-border rounded-lg bg-card shadow-surface overflow-hidden">
              {pageItems.map((d) => {
                const used = lastUsedMs(d);
                const live = d.connected ?? (used > 0 && Date.now() - used < ACTIVE_WINDOW_MS);
                const note = staleNote(d, Date.now());
                const rowBusy = revoking === d.deviceId || busy;
                const name = deviceName(d);
                // Right-click mirrors the ⋮ menu: rename the row, forget it
                // (housekeeping) or revoke it (a ban), with the same guards.
                const rowActions: RowAction[] = [
                  {
                    key: "rename",
                    label: "Rename",
                    icon: Pencil,
                    disabled: rowBusy,
                    onSelect: () => startRename(d),
                  },
                  {
                    key: "forget",
                    label: "Forget",
                    icon: Trash2,
                    disabled: rowBusy,
                    onSelect: () => void forget(d),
                  },
                  {
                    key: "revoke",
                    label: "Revoke",
                    icon: ShieldOff,
                    destructive: true,
                    separatorBefore: true,
                    disabled: rowBusy,
                    onSelect: () => void revoke(d),
                  },
                ];
                return (
                  <RowActionsContextMenu key={d.deviceId} items={rowActions}>
                  <li className="flex items-center gap-3 px-3 py-2 bg-card">
                    <MonitorSmartphone className="w-4 h-4 text-muted-foreground shrink-0" />
                    <div className="min-w-0 flex-1">
                      {renamingId === d.deviceId ? (
                        <div className="flex items-center gap-2">
                          <Input
                            autoFocus
                            aria-label={`Name for ${name}`}
                            maxLength={64}
                            placeholder={d.displayName || "Name this device"}
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void submitRename(d);
                              if (e.key === "Escape") setRenamingId(null);
                            }}
                            className="h-7 text-sm"
                          />
                          <button
                            onClick={() => void submitRename(d)}
                            className="h-7 px-2 rounded-md border border-border text-xs hover:bg-muted transition-colors shrink-0"
                          >
                            Save
                          </button>
                          <button
                            onClick={() => setRenamingId(null)}
                            className="h-7 px-2 rounded-md border border-border text-xs hover:bg-muted transition-colors shrink-0"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-foreground truncate">
                              {name}
                            </span>
                            {live && (
                              <span
                                title="Connected now"
                                className="text-[10px] font-medium px-1.5 py-px rounded bg-emerald-500/10 text-[hsl(var(--tone-success-fg))] shrink-0"
                              >
                                Connected
                              </span>
                            )}
                            {note && (
                              <span className="text-[10px] font-medium px-1.5 py-px rounded bg-muted text-muted-foreground shrink-0">
                                {note}
                              </span>
                            )}
                            {d.pushStatus === "not-configured" && (
                              <span
                                title="This installation has no push provider or relay configured for this device"
                                className="text-[10px] font-medium px-1.5 py-px rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 shrink-0"
                              >
                                push not set up on this installation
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
                        </>
                      )}
                    </div>
                    <button
                      onClick={() => void forget(d)}
                      disabled={rowBusy}
                      aria-label={`Forget ${name}`}
                      title={`Forget this device. ${FORGET_EXPLANATION}`}
                      className="flex items-center gap-1.5 h-7 px-2 sm:px-2.5 rounded-md border border-border text-xs text-foreground hover:bg-muted transition-colors disabled:opacity-50 shrink-0"
                    >
                      {revoking === d.deviceId ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      <span className="hidden sm:inline">Forget</span>
                    </button>
                    <RowActionsDropdown
                      items={rowActions}
                      ariaLabel={`Actions for ${name}`}
                      triggerClassName="shrink-0"
                    />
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

        {(storedBindings.length > 0 || execOverrides.length > 0) && (
          <div className="space-y-3 pt-2">
            <h2 className="text-sm font-semibold text-foreground">
              Linked chats and command permissions
            </h2>

            {storedBindings.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xs text-muted-foreground">
                  Chat conversations tied to a chat ({storedBindings.length})
                </div>
                <ul className="divide-y divide-border rounded-lg bg-card shadow-surface overflow-hidden">
                  {storedBindings.map((binding) => {
                    const key = `${binding.channel}:${binding.accountId}:${binding.conversationId}`;
                    const rowBusy = unbindingKey === key || busy;
                    const convLabel = describeChannelConversation(binding.channel, binding.conversationId);
                    const targetLabel = describeSessionTarget(binding.targetSessionKey, agentNames, sessionTitles);
                    return (
                      <li key={key} className="flex items-center justify-between gap-3 px-3 py-2 bg-card">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-foreground truncate">
                              {convLabel}
                            </span>
                            {binding.isKnownNonOwner === true && (
                              <span className="text-[10px] font-medium px-1.5 py-px rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 shrink-0">
                                Set by another person
                              </span>
                            )}
                            {binding.indefinite && (
                              <span className="text-[10px] font-medium px-1.5 py-px rounded bg-muted text-muted-foreground shrink-0">
                                No expiry
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-muted-foreground truncate">
                            Tied to {targetLabel}
                            {binding.boundBy ? ` · set by ${binding.boundBy}` : ""}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs shrink-0"
                          disabled={rowBusy}
                          onClick={() => void unbindChannelBinding(binding)}
                        >
                          {unbindingKey === key ? <Loader2 className="animate-spin" /> : <Unlink />}
                          Unlink
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {execOverrides.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xs text-muted-foreground">
                  Chats with wider command permissions ({execOverrides.length})
                </div>
                <ul className="divide-y divide-border rounded-lg bg-card shadow-surface overflow-hidden">
                  {execOverrides.map((override) => {
                    const rowBusy = resettingExecKey === override.sessionKey || busy;
                    const chatLabel = describeSessionTarget(override.sessionKey, agentNames, sessionTitles);
                    const summary = describeExecPermission(override);
                    return (
                      <li key={override.sessionKey} className="flex items-center justify-between gap-3 px-3 py-2 bg-card">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-foreground truncate">
                            {chatLabel}
                          </div>
                          <div className="text-[11px] text-muted-foreground truncate">{summary}</div>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs shrink-0"
                          disabled={rowBusy}
                          onClick={() => void resetExecOverride(override)}
                        >
                          {resettingExecKey === override.sessionKey ? (
                            <Loader2 className="animate-spin" />
                          ) : (
                            <RotateCcw />
                          )}
                          Reset permissions
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </PageShell>
  );
}
