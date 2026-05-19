import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import PageShell from "@/components/PageShell";
import { useGateway } from "@/gateway/hooks";
import {
  AlertTriangle,
  ChevronDown,
  Loader2,
  MessageCircle,
  Plug,
  PlugZap,
  Power,
  RefreshCcw,
} from "lucide-react";

// ---------------------------------------------------------------------------
// channels.status payload shape (subset we use)
// ---------------------------------------------------------------------------

type ChannelAccount = {
  accountId: string;
  name?: string;
  enabled?: boolean;
  configured?: boolean;
  linked?: boolean;
  running?: boolean;
  connected?: boolean;
  healthState?: string;
  lastError?: string | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastConnectedAt?: number | null;
  reconnectAttempts?: number;
  audience?: string;
  audienceType?: string;
  mode?: string;
};

type ChannelSummary = { configured?: boolean; [k: string]: unknown };

type StatusPayload = {
  ts?: number;
  channelOrder?: string[];
  channelLabels?: Record<string, string>;
  channelDetailLabels?: Record<string, string>;
  channels?: Record<string, ChannelSummary>;
  channelAccounts?: Record<string, ChannelAccount[]>;
  channelDefaultAccountId?: Record<string, string>;
};

// ---------------------------------------------------------------------------
// Connection status -- one bucket per visible state.
// ---------------------------------------------------------------------------

type Bucket = "connected" | "configured" | "error" | "unconfigured";

// Plugins put setup-state strings in `lastError` (e.g. WhatsApp reports
// "not linked" until QR pairing). Treat those as "needs setup", not "error".
const SETUP_STATE_RE = /^(not\s*(linked|paired|logged\s*in|configured)|no\s+(auth|credentials|token|session)|missing\s+(token|credentials|auth)|unconfigured|disconnected)\.?$/i;

function isSetupStateMessage(msg: string | null | undefined): boolean {
  return !!msg && SETUP_STATE_RE.test(msg.trim());
}

function bucketFor(account: ChannelAccount): Bucket {
  const live = account.connected || account.running || account.linked;
  if (live) return "connected";
  // Plugin explicitly tells us it's not set up (e.g. WhatsApp "not linked").
  // This overrides `configured: true` -- the auth dir might exist on disk but
  // the channel itself says there's no usable session.
  if (isSetupStateMessage(account.lastError)) return "unconfigured";
  if (account.lastError) return "error";
  if (account.configured) return "configured";
  return "unconfigured";
}

const BUCKET_META: Record<
  Bucket,
  { label: string; tone: string; dot: string }
> = {
  connected: {
    label: "Connected",
    tone: "bg-green-100 text-green-800 dark:bg-green-950/50 dark:text-green-400",
    dot: "bg-green-500",
  },
  configured: {
    label: "Idle",
    tone: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground",
  },
  error: {
    label: "Error",
    tone: "bg-destructive/10 text-destructive",
    dot: "bg-destructive",
  },
  unconfigured: {
    label: "Not set up",
    tone: "bg-muted text-muted-foreground",
    dot: "bg-border",
  },
};

// ---------------------------------------------------------------------------
// Relative time formatting -- short and unobtrusive.
// ---------------------------------------------------------------------------

function relTime(ts: number | null | undefined): string | null {
  if (!ts) return null;
  const diff = Date.now() - ts;
  if (diff < 0) return "just now";
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return new Date(ts).toLocaleDateString();
}

// ---------------------------------------------------------------------------

type ConfirmState = { channel: string; accountId: string } | null;

export default function Messaging() {
  const gw = useGateway();
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [opError, setOpError] = useState<Record<string, string>>({});

  const fetchStatus = useCallback(async (opts?: { probe?: boolean; silent?: boolean }) => {
    if (!opts?.silent) {
      if (status === null) setLoading(true);
      else setRefreshing(true);
    }
    setError(null);
    const res = await gw.request("channels.status", { probe: opts?.probe ?? false });
    if (res.ok && res.payload) {
      setStatus(res.payload as StatusPayload);
    } else {
      const errPayload = (res.payload ?? {}) as { error?: string; message?: string };
      setError(
        errPayload.message
          ?? errPayload.error
          ?? (res.error as { message?: string } | undefined)?.message
          ?? "Couldn't load messaging status.",
      );
    }
    setLoading(false);
    setRefreshing(false);
  }, [gw, status]);

  useEffect(() => { void fetchStatus({ probe: false }); /* initial */ }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const disconnect = useCallback(async (channel: string, accountId: string) => {
    const key = `${channel}:${accountId}`;
    const channelLabel = status?.channelLabels?.[channel] ?? channel;
    setBusy((b) => ({ ...b, [key]: true }));
    setOpError((e) => { const n = { ...e }; delete n[key]; return n; });
    const res = await gw.request("channels.logout", { channel, accountId });
    setBusy((b) => { const n = { ...b }; delete n[key]; return n; });
    setConfirm(null);

    if (!res.ok) {
      const errPayload = (res.payload ?? {}) as { error?: string; message?: string };
      const msg =
        errPayload.message
        ?? errPayload.error
        ?? (res.error as { message?: string } | undefined)?.message
        ?? "Disconnect failed.";
      setOpError((e) => ({ ...e, [key]: msg }));
      toast.error(`${channelLabel}: ${msg}`);
      return;
    }

    // Server returned ok. Inspect cleared/loggedOut so we don't silently report
    // "success" when nothing actually happened (e.g. auth dir already empty).
    const payload = (res.payload ?? {}) as { cleared?: boolean; loggedOut?: boolean };
    const cleared = payload.cleared === true;
    const loggedOut = payload.loggedOut === true || cleared;

    if (loggedOut) {
      // Optimistically flip runtime flags so the row updates immediately --
      // the server's status snapshot may take a probe round-trip to catch up.
      setStatus((prev) => {
        if (!prev) return prev;
        const accs = prev.channelAccounts?.[channel];
        if (!accs) return prev;
        const next = accs.map((a) => a.accountId === accountId
          ? { ...a, connected: false, linked: false, running: false, configured: false, lastError: null }
          : a);
        return {
          ...prev,
          channelAccounts: { ...prev.channelAccounts, [channel]: next },
        };
      });
      toast.success(`${channelLabel} disconnected`);
    } else {
      // Plugin returned without clearing -- usually means the account had no
      // active session/credentials to log out of. Tell the user explicitly.
      toast.message(`${channelLabel}: nothing to disconnect`, {
        description: "No active session or stored credentials were found for this account.",
      });
    }

    // Re-probe so the runtime snapshot catches up with the server state.
    await fetchStatus({ probe: true, silent: true });
  }, [gw, fetchStatus, status]);

  const visibleChannels = useMemo(() => {
    if (!status) return [];
    const order = status.channelOrder ?? Object.keys(status.channels ?? {});
    return order.filter((id) => {
      if ((status.channels ?? {})[id] === undefined) return false;
      const norm = id.toLowerCase();
      if (norm === "email" || norm === "imessage") return false;
      return true;
    });
  }, [status]);

  const totals = useMemo(() => {
    if (!status) return { connected: 0, accounts: 0, channels: 0 };
    let connected = 0;
    let accounts = 0;
    for (const id of visibleChannels) {
      const list = status.channelAccounts?.[id] ?? [];
      accounts += list.length;
      for (const a of list) if (bucketFor(a) === "connected") connected += 1;
    }
    return { connected, accounts, channels: visibleChannels.length };
  }, [status, visibleChannels]);

  return (
    <PageShell maxWidth="full" padding="px-6 py-8">
      <div className="space-y-8">
        {/* Page header */}
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5 text-brand-icon" strokeWidth={2} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-semibold leading-tight">Messaging</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Connections to messaging platforms your agents can talk through. Set up new connections with the matching <span className="font-mono text-[12px]">connect</span> skill (e.g. <span className="font-mono text-[12px]">whatsapp-connect</span>) — they show up here once configured.
            </p>
          </div>
        </div>

        {/* Refresh */}
        <div className="flex items-start justify-end gap-4">
          <button
            onClick={() => void fetchStatus({ probe: true })}
            disabled={refreshing || loading}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-50"
            title="Re-check every connection"
          >
            {refreshing
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              : <RefreshCcw className="w-3.5 h-3.5" aria-hidden="true" />}
            {refreshing ? "Checking…" : "Refresh"}
          </button>
        </div>

        {/* Top-level error */}
        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <div className="font-medium mb-0.5">Couldn&rsquo;t load</div>
            <div className="text-xs opacity-90">{error}</div>
          </div>
        )}

        {loading && !status ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : visibleChannels.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card flex flex-col items-center justify-center text-center py-14 px-6">
            <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
              <Plug className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
            </div>
            <p className="text-sm font-medium text-foreground">No messaging plugins yet</p>
            <p className="text-xs text-muted-foreground mt-1 max-w-sm">
              Run a <span className="font-mono">*-connect</span> skill (e.g. <span className="font-mono">whatsapp-connect</span>) to wire up the first channel.
            </p>
          </div>
        ) : (
          <>
            {/* Quick totals */}
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${BUCKET_META.connected.dot}`} />
                {totals.connected} connected
              </span>
              <span>·</span>
              <span>{totals.accounts} {totals.accounts === 1 ? "account" : "accounts"}</span>
              <span>·</span>
              <span>{totals.channels} {totals.channels === 1 ? "channel" : "channels"}</span>
            </div>

            <div className="grid gap-2">
              {visibleChannels.map((id) => {
                const label = status?.channelLabels?.[id] ?? id;
                const accounts = status?.channelAccounts?.[id] ?? [];
                const channelConfigured = status?.channels?.[id]?.configured ?? false;
                const isOpen = expanded[id] ?? accounts.some((a) => bucketFor(a) === "error");

                // Card-level summary bucket = best of any account, or unconfigured.
                const bestBucket: Bucket =
                  accounts.some((a) => bucketFor(a) === "connected") ? "connected" :
                  accounts.some((a) => bucketFor(a) === "error") ? "error" :
                  accounts.some((a) => bucketFor(a) === "configured") ? "configured" :
                  "unconfigured";
                const meta = BUCKET_META[bestBucket];
                const enabled = bestBucket !== "unconfigured";

                return (
                  <div
                    key={id}
                    className={`rounded-lg border transition-colors ${
                      enabled ? "border-border bg-card" : "border-border/60 bg-muted/20"
                    }`}
                  >
                    <button
                      onClick={() => setExpanded((m) => ({ ...m, [id]: !isOpen }))}
                      aria-expanded={isOpen}
                      aria-controls={`channel-panel-${id}`}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left"
                    >
                      <div className={`flex items-center justify-center w-9 h-9 rounded-lg ${enabled ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}>
                        {enabled
                          ? <PlugZap className="w-4 h-4" aria-hidden="true" />
                          : <MessageCircle className="w-4 h-4" aria-hidden="true" />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{label}</span>
                          <span className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full ${meta.tone}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                            {meta.label}
                          </span>
                          {accounts.length > 1 && (
                            <span className="text-[11px] text-muted-foreground">{accounts.length} accounts</span>
                          )}
                        </div>
                        {!enabled && (
                          <p className="text-xs text-muted-foreground mt-0.5">
                            Run the <span className="font-mono" translate="no">{id}-connect</span> skill to enable.
                          </p>
                        )}
                        {enabled && accounts.length === 1 && (
                          <p className="text-xs text-muted-foreground mt-0.5 truncate">
                            <AccountSubtitle account={accounts[0]} />
                          </p>
                        )}
                      </div>
                      <ChevronDown
                        aria-hidden="true"
                        className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${isOpen ? "" : "-rotate-90"}`}
                      />
                    </button>

                    {isOpen && accounts.length > 0 && (
                      <div id={`channel-panel-${id}`} className="border-t border-border/50 divide-y divide-border/50">
                        {accounts.map((acc) => {
                          const key = `${id}:${acc.accountId}`;
                          const accBucket = bucketFor(acc);
                          const accMeta = BUCKET_META[accBucket];
                          // Hide the DEFAULT chip when there's only one account
                          // and its id is literally "default" -- it adds nothing.
                          const isDefault = status?.channelDefaultAccountId?.[id] === acc.accountId;
                          const showDefaultChip =
                            isDefault && !(accounts.length === 1 && acc.accountId === "default");
                          const lastSeen = relTime(acc.lastInboundAt) ?? relTime(acc.lastOutboundAt) ?? relTime(acc.lastConnectedAt);
                          const isBusy = !!busy[key];
                          const opErr = opError[key];
                          // The display name "default" is just the account-id
                          // fallback; show the channel label instead so the row
                          // doesn't read "default" against a "WhatsApp" card.
                          const accName = acc.name
                            ? acc.name
                            : acc.accountId === "default" ? label : acc.accountId;
                          return (
                            <div key={acc.accountId} className="flex items-center gap-3 px-4 py-2.5">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm text-foreground font-medium truncate">
                                    {accName}
                                  </span>
                                  {showDefaultChip && (
                                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground">default</span>
                                  )}
                                  <span className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full ${accMeta.tone}`}>
                                    <span className={`w-1.5 h-1.5 rounded-full ${accMeta.dot}`} />
                                    {accMeta.label}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground flex-wrap">
                                  {acc.audience && (
                                    <span className="font-mono truncate max-w-[18rem]" title={acc.audience} translate="no">{acc.audience}</span>
                                  )}
                                  {lastSeen && <span>· {lastSeen}</span>}
                                  {opErr && (
                                    <span className="inline-flex items-center gap-1 text-destructive">
                                      <AlertTriangle className="w-3 h-3" aria-hidden="true" /> {opErr}
                                    </span>
                                  )}
                                  {!opErr && acc.lastError && accBucket === "error" && (
                                    <span className="inline-flex items-center gap-1 text-destructive truncate max-w-[24rem]" title={acc.lastError}>
                                      <AlertTriangle className="w-3 h-3" aria-hidden="true" /> {acc.lastError}
                                    </span>
                                  )}
                                </div>
                              </div>
                              {accBucket !== "unconfigured" && (
                                <button
                                  onClick={() => setConfirm({ channel: id, accountId: acc.accountId })}
                                  disabled={isBusy}
                                  className="shrink-0 inline-flex items-center gap-1 rounded-xl border border-border px-2 py-1 text-xs text-muted-foreground hover:text-destructive hover:border-destructive/40 disabled:opacity-50"
                                  title="Disconnect this account"
                                  aria-label={`Disconnect ${acc.name || acc.accountId}`}
                                >
                                  {isBusy
                                    ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                    : <Power className="w-3 h-3" aria-hidden="true" />}
                                  Disconnect
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {isOpen && accounts.length === 0 && (
                      <div id={`channel-panel-${id}`} className="border-t border-border/50 px-4 py-3 text-xs text-muted-foreground">
                        {channelConfigured
                          ? "Plugin is installed but has no accounts yet."
                          : <>No accounts. Run the <span className="font-mono" translate="no">{id}-connect</span> skill to add one.</>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Disconnect confirmation -- minimal inline dialog, same shadow/border vocabulary */}
      {confirm && (
        <DisconnectDialog
          channelLabel={status?.channelLabels?.[confirm.channel] ?? confirm.channel}
          accountId={confirm.accountId}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void disconnect(confirm.channel, confirm.accountId)}
        />
      )}
    </PageShell>
  );
}

function DisconnectDialog({
  channelLabel,
  accountId,
  onCancel,
  onConfirm,
}: {
  channelLabel: string;
  accountId: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  // Esc-to-close + focus the confirm button on open. Tiny but matters.
  useEffect(() => {
    confirmBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="disconnect-dialog-title"
      className="fixed inset-0 z-40 bg-background/70 backdrop-blur-sm flex items-center justify-center p-4"
      style={{ overscrollBehavior: "contain" }}
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded-lg border border-border bg-card shadow-lg p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="disconnect-dialog-title" className="text-sm font-semibold text-foreground mb-1">
          Disconnect this account?
        </h2>
        <p className="text-xs text-muted-foreground mb-4">
          Logs out <span className="font-mono" translate="no">{accountId}</span> from <span className="font-medium">{channelLabel}</span>. You can reconnect later by running the matching connect skill.
        </p>
        <div className="flex items-center justify-end gap-2">
          <button
            onClick={onCancel}
            className="text-xs text-muted-foreground hover:text-foreground px-2 py-1.5"
          >
            Cancel
          </button>
          <button
            ref={confirmBtnRef}
            onClick={onConfirm}
            className="inline-flex items-center gap-1 rounded-full bg-destructive text-destructive-foreground px-3 py-1.5 text-xs hover:bg-destructive/90"
          >
            <Power className="w-3 h-3" aria-hidden="true" />
            Disconnect
          </button>
        </div>
      </div>
    </div>
  );
}

function AccountSubtitle({ account }: { account: ChannelAccount }) {
  const name = account.name || account.accountId;
  const last = relTime(account.lastInboundAt) ?? relTime(account.lastOutboundAt) ?? relTime(account.lastConnectedAt);
  if (account.lastError && !account.connected && !isSetupStateMessage(account.lastError)) {
    return <>{account.lastError}</>;
  }
  if (last) return <>{name} · last activity {last}</>;
  return <>{name}</>;
}
