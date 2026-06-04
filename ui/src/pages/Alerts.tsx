import { useCallback, useEffect, useMemo, useState } from "react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { useGateway } from "@/gateway/hooks";
import { useOperatorRequests, type OperatorRequest } from "@/gateway/jobsApi";
import {
  Bell,
  Check,
  ChevronDown,
  MessageCircle,
  Send,
  AlertTriangle,
  Power,
  Inbox,
  History,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Channel catalogue -- what we know about each supported channel, with the
// fields to collect and a human label. Keys match channel plugin ids in
// OpenClaw and the `operator.channels.<id>` config shape.
// ---------------------------------------------------------------------------

type ChannelSpec = {
  id: string;
  label: string;
  /** One-line description shown on the card. */
  blurb: string;
  /** Fields to collect. The first field is shown as the "target" summary. */
  fields: Array<{ key: string; label: string; placeholder: string; optional?: boolean }>;
};

// Channels listed here are supported by the OpenClaw plugin runtime shipped
// with this gateway build. To add a new channel, verify the runtime exposes
// `api.runtime.channel.<id>.sendMessage<Channel>(to, text, opts?)` and add
// both here and to CHANNEL_SEND_FN in plugin/index.ts.
const CHANNEL_CATALOGUE: ChannelSpec[] = [
  { id: "in-app",    label: "In-app bell", blurb: "Always on. Notifications appear in the bell icon and on this page.",      fields: [] },
  { id: "telegram",  label: "Telegram",    blurb: "DM the operator on Telegram. Needs their chat id.",                        fields: [{ key: "chat_id", label: "Chat ID",        placeholder: "e.g. 123456789 (ask @userinfobot on Telegram)" }, { key: "account", label: "Bot account",      placeholder: "optional — which bot to send from", optional: true }] },
  { id: "slack",     label: "Slack",       blurb: "DM via a configured Slack workspace.",                                     fields: [{ key: "user_id", label: "Slack user ID",  placeholder: "e.g. U01ABC" },                                 { key: "account", label: "Workspace",       placeholder: "optional — which Slack account", optional: true }] },
  { id: "whatsapp",  label: "WhatsApp",    blurb: "DM over WhatsApp. Run the whatsapp-connect skill first.",                  fields: [{ key: "jid",     label: "JID",             placeholder: "e.g. 447700900456@c.us" },                       { key: "account", label: "Account",         placeholder: "optional", optional: true }] },
  { id: "signal",    label: "Signal",      blurb: "DM over Signal.",                                                          fields: [{ key: "to",      label: "Phone or UUID",   placeholder: "e.g. +447700900456" }] },
  { id: "discord",   label: "Discord",     blurb: "DM over Discord.",                                                         fields: [{ key: "user_id", label: "Discord user ID", placeholder: "e.g. 123456789012345678" },                      { key: "account", label: "Account",         placeholder: "optional", optional: true }] },
  { id: "line",      label: "LINE",        blurb: "DM over LINE.",                                                            fields: [{ key: "user_id", label: "LINE user ID",    placeholder: "User id" }] },
];

const CATALOGUE_BY_ID: Record<string, ChannelSpec> = Object.fromEntries(CHANNEL_CATALOGUE.map((c) => [c.id, c]));

// ---------------------------------------------------------------------------
// Urgency tiers -- plain-language labels, backed by the config tier keys.
// ---------------------------------------------------------------------------

type Tier = { key: "critical" | "normal" | "fyi"; label: string; blurb: string };

const TIERS: Tier[] = [
  { key: "critical", label: "Urgent",   blurb: "Wake me up. Use every channel I have toggled on here." },
  { key: "normal",   label: "Normal",   blurb: "Work-hours visibility. Most asks land here." },
  { key: "fyi",      label: "Quiet",    blurb: "Low priority. Usually just the in-app bell." },
];

// ---------------------------------------------------------------------------

type ChannelTarget = Record<string, string>;
/**
 * Canonical shape: each channel id maps to an ARRAY of targets. In-app has an
 * empty array (no target fields). Legacy single-object configs arrive
 * normalised from the gateway.
 */
type ChannelTargets = Record<string, ChannelTarget[]>;
type Routing = Partial<Record<"default" | Tier["key"], string[]>>;

export default function Alerts() {
  const gw = useGateway();
  const [channels, setChannels] = useState<ChannelTargets>({});
  const [routing, setRouting] = useState<Routing>({});
  const [loading, setLoading] = useState(true);

  // UI state
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [testState, setTestState] = useState<Record<string, "testing" | "ok" | "fail">>({});
  const [testError, setTestError] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"routing" | "channels" | "history">("routing");

  const { requests: pendingRequests, respond: respondToRequest, cancel: cancelRequest } = useOperatorRequests({ status: "pending", limit: 50 });
  const [history, setHistory] = useState<OperatorRequest[]>([]);

  const refreshConfig = useCallback(async () => {
    const res = await gw.request("operator.getConfig");
    if (res.ok && res.payload) {
      const payload = res.payload as { channels?: ChannelTargets; routing?: Routing };
      setChannels(payload.channels ?? {});
      setRouting(payload.routing ?? {});
    }
    setLoading(false);
  }, [gw]);

  const refreshHistory = useCallback(async () => {
    const res = await gw.request("operator.listRequests", { limit: 50 });
    if (res.ok && res.payload) {
      setHistory(((res.payload as { requests?: OperatorRequest[] }).requests ?? []).filter((r) => r.status !== "pending"));
    }
  }, [gw]);

  useEffect(() => { void refreshConfig(); void refreshHistory(); }, [refreshConfig, refreshHistory]);

  const saveConfig = useCallback(async (patch: { channels?: ChannelTargets | Record<string, null>; routing?: Routing }) => {
    setSaveError(null);
    const res = await gw.request("operator.setConfig", patch);
    if (res.ok && res.payload) {
      const payload = res.payload as { channels?: ChannelTargets; routing?: Routing };
      setChannels(payload.channels ?? {});
      setRouting(payload.routing ?? {});
      return true;
    }
    const errPayload = (res.payload ?? {}) as { error?: string; message?: string };
    const errMsg = errPayload.message
      ?? errPayload.error
      ?? (res.error as { message?: string } | undefined)?.message
      ?? "Save failed. The gateway may not have the operator.setConfig method -- try restarting it after rebuilding the plugin.";
    setSaveError(errMsg);
    return false;
  }, [gw]);

  const isEnabled = useCallback(
    (id: string) => id === "in-app" || (channels[id]?.length ?? 0) > 0,
    [channels],
  );

  const draftFor = useCallback(
    (id: string) => drafts[id] ?? {},
    [drafts],
  );

  const updateDraft = useCallback((id: string, key: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), [key]: value } }));
  }, []);

  /**
   * Turn the in-flight draft into a target and append it to the channel's
   * target array. Works for both "first target" (channel was off) and
   * "add another" (channel already on).
   */
  const addTarget = useCallback(async (spec: ChannelSpec) => {
    if (spec.id === "in-app") return false;
    const draft = draftFor(spec.id);
    const next: ChannelTarget = {};
    for (const f of spec.fields) {
      const v = (draft[f.key] ?? "").trim();
      if (v) next[f.key] = v;
    }
    const requiredField = spec.fields.find((f) => !f.optional);
    if (requiredField && !next[requiredField.key]) return false;

    const currentTargets = channels[spec.id] ?? [];
    const ok = await saveConfig({ channels: { [spec.id]: [...currentTargets, next] } });
    if (ok) {
      setDrafts((prev) => { const n = { ...prev }; delete n[spec.id]; return n; });
      setExpandedId(null);
    }
    return ok;
  }, [channels, draftFor, saveConfig]);

  const removeTarget = useCallback(async (channelId: string, index: number) => {
    if (channelId === "in-app") return;
    const current = channels[channelId] ?? [];
    const next = current.filter((_, i) => i !== index);
    if (next.length === 0) {
      // Channel now has no targets -- disable it fully and strip from routing.
      await saveConfig({ channels: { [channelId]: null } as Record<string, null> });
      const nextRouting: Routing = {};
      for (const [k, v] of Object.entries(routing)) {
        if (Array.isArray(v)) nextRouting[k as keyof Routing] = v.filter((c) => c !== channelId);
      }
      if (Object.keys(nextRouting).length > 0) await saveConfig({ routing: nextRouting });
    } else {
      await saveConfig({ channels: { [channelId]: next } });
    }
  }, [channels, routing, saveConfig]);

  const disableChannel = useCallback(async (id: string) => {
    if (id === "in-app") return;
    await saveConfig({ channels: { [id]: null } as Record<string, null> });
    const nextRouting: Routing = {};
    for (const [k, v] of Object.entries(routing)) {
      if (Array.isArray(v)) nextRouting[k as keyof Routing] = v.filter((c) => c !== id);
    }
    if (Object.keys(nextRouting).length > 0) await saveConfig({ routing: nextRouting });
  }, [routing, saveConfig]);

  const toggleTier = useCallback(async (tier: Tier["key"], channelId: string) => {
    const current = new Set(routing[tier] ?? []);
    if (current.has(channelId)) current.delete(channelId);
    else current.add(channelId);
    await saveConfig({ routing: { [tier]: Array.from(current) } });
  }, [routing, saveConfig]);

  /**
   * Tests every target on a channel. The backend returns per-target failures
   * tagged as `channel[label]` or `channel[#index]`, which we parse into a
   * per-target error map keyed by the same tag the UI displays.
   */
  const [targetErrors, setTargetErrors] = useState<Record<string, Record<string, string>>>({});

  const testChannel = useCallback(async (channelId: string) => {
    setTestState((s) => ({ ...s, [channelId]: "testing" }));
    setTestError((s) => { const n = { ...s }; delete n[channelId]; return n; });
    setTargetErrors((s) => { const n = { ...s }; delete n[channelId]; return n; });
    const res = await gw.request("operator.testChannel", { channel: channelId });
    const payload = (res.payload ?? {}) as { ok?: boolean; error?: string; failed?: Array<{ channel: string; error: string }> };

    // Parse per-target failures. Tag format: "channelId[label]" or "channelId[#N]" or bare "channelId".
    const perTarget: Record<string, string> = {};
    for (const f of payload.failed ?? []) {
      const m = f.channel.match(/^[^[]+\[(.+)\]$/);
      const key = m ? m[1] : "*"; // "*" = channel-level failure with no target tag
      perTarget[key] = f.error;
    }
    setTargetErrors((s) => ({ ...s, [channelId]: perTarget }));

    if (res.ok && payload.ok) {
      setTestState((s) => ({ ...s, [channelId]: "ok" }));
    } else {
      setTestState((s) => ({ ...s, [channelId]: "fail" }));
      setTestError((s) => ({ ...s, [channelId]: payload.error ?? "send_failed" }));
    }
  }, [gw]);

  /** Human label for a target: the user-supplied label, or a fallback summary. */
  const targetLabel = useCallback((spec: ChannelSpec, t: ChannelTarget, index: number): { label: string; key: string } => {
    const label = typeof t.label === "string" && t.label.trim() ? t.label.trim() : "";
    const primary = spec.fields[0] ? t[spec.fields[0].key] : undefined;
    if (label) return { label, key: label };
    if (primary) return { label: primary, key: `#${index}` };
    return { label: `target ${index + 1}`, key: `#${index}` };
  }, []);

  const enabledChannelIds = useMemo(
    () => CHANNEL_CATALOGUE.filter((c) => isEnabled(c.id)).map((c) => c.id),
    [isEnabled],
  );

  return (
    <PageShell maxWidth="full" padding="p-6">
      <div className="space-y-6">
      <PageHeader
        icon={Bell}
        title="Alerts"
        description="When an agent or flow needs to ask you something, we send it everywhere you've turned on below. Your reply on any channel comes straight back."
      />

      {saveError && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <div className="font-medium mb-0.5">Couldn&rsquo;t save</div>
          <div className="text-xs opacity-90">{saveError}</div>
        </div>
      )}

      {/* Waiting for you -- only renders when non-empty */}
      {pendingRequests.length > 0 && (
        <section className="rounded-lg border border-[hsl(var(--status-warn))/0.3] bg-[hsl(var(--status-warn))/0.06] p-5">
          <div className="flex items-center gap-2 mb-4">
            <Inbox className="w-4 h-4 text-[hsl(var(--status-warn))]" />
            <h2 className="text-sm font-bold text-foreground">Waiting for you</h2>
            <span className="text-xs text-muted-foreground">{pendingRequests.length} pending</span>
          </div>
          <div className="space-y-4">
            {pendingRequests.map((req) => (
              <PendingRow
                key={req.id}
                request={req}
                onRespond={async (answer) => { await respondToRequest(req.id, answer); await refreshHistory(); }}
                onCancel={async () => { await cancelRequest(req.id); await refreshHistory(); }}
              />
            ))}
          </div>
        </section>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          {/* Tab bar — horizontally scrollable on narrow screens so the
              3 long labels stay one-line instead of wrapping into
              two-line chips. Short labels swap in on mobile to keep
              tap targets clean. */}
          <div className="flex items-center gap-5 sm:gap-8 border-b border-border overflow-x-auto scrollbar-none -mx-1 px-1">
            {[
              { key: "routing" as const,  label: "What to send where", short: "Routing" },
              { key: "channels" as const, label: "Where to reach you", short: "Channels" },
              { key: "history" as const,  label: "Recent messages",    short: "History" },
            ].map((tab) => (
              <button
                key={tab.key}
                onClick={() => { setActiveTab(tab.key); if (tab.key === "history") void refreshHistory(); }}
                className={`shrink-0 py-3 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors cursor-pointer ${
                  activeTab === tab.key
                    ? "border-brand-icon text-foreground font-bold"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className="hidden sm:inline">{tab.label}</span>
                <span className="sm:hidden">{tab.short}</span>
              </button>
            ))}
          </div>

          {/* Tab 1: routing */}
          {activeTab === "routing" && (
            <section className="!mt-6">
              <p className="text-sm text-muted-foreground mb-6 max-w-2xl">
                Pick which channels get which kinds of notification. The in-app bell is always included as a backup.
              </p>
              <div className="space-y-3">
                {TIERS.map((tier) => {
                  const selected = new Set(routing[tier.key] ?? []);
                  return (
                    <div key={tier.key} className="rounded-lg border border-border bg-card p-5">
                      <div className="mb-4">
                        <div className="text-sm font-bold text-foreground">{tier.label}</div>
                        <div className="text-xs text-muted-foreground mt-0.5">{tier.blurb}</div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {enabledChannelIds.map((id) => {
                          const spec = CATALOGUE_BY_ID[id];
                          const active = id === "in-app" || selected.has(id);
                          const forced = id === "in-app";
                          return (
                            <button
                              key={id}
                              onClick={() => { if (!forced) void toggleTier(tier.key, id); }}
                              disabled={forced}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
                                active
                                  ? "border-brand-icon/40 bg-brand-icon/10 text-brand-icon"
                                  : "border-border bg-card text-muted-foreground hover:bg-accent"
                              } ${forced ? "cursor-default" : "cursor-pointer"}`}
                              title={forced ? "In-app is always included" : active ? "Click to remove" : "Click to add"}
                            >
                              {active && <Check className="w-3 h-3" />}
                              {spec?.label ?? id}
                            </button>
                          );
                        })}
                        <button
                          onClick={() => setActiveTab("channels")}
                          className="inline-flex items-center gap-1 rounded-full border border-dashed border-border bg-card px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer transition-colors"
                          title="Add another channel"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Tab 2: channels */}
          {activeTab === "channels" && (
            <section className="!mt-6">
              <p className="text-sm text-muted-foreground mb-6 max-w-2xl">
                Toggle on every place you want to receive messages. Each channel can have several contacts (e.g. two Telegram chats, or work &amp; personal email). The in-app bell is always on.
              </p>
              <div className="grid gap-4">
              {CHANNEL_CATALOGUE.map((spec) => {
                const enabled = isEnabled(spec.id);
                const state = testState[spec.id];
                const targets = channels[spec.id] ?? [];
                const isExpanded = expandedId === spec.id;
                const perTarget = targetErrors[spec.id] ?? {};

                return (
                  <div
                    key={spec.id}
                    className={`rounded-lg border transition-colors overflow-hidden ${
                      enabled ? "border-border bg-card" : "border-border/60 bg-muted/20"
                    }`}
                  >
                    {/* Row layout: on phones we stack so the buttons get their own
                        line below the description — the inline arrangement was
                        running the primary button off the right edge once you
                        added the icon, label, description, Test, and On/Off
                        chips together. From sm: up the inline layout returns. */}
                    {/* Single tight row on every breakpoint: icon · (title +
                        single-line blurb) · action buttons. items-center keeps
                        the button vertically centered with the title so the
                        card feels balanced; truncate stops the blurb wrapping
                        and pushing the height. */}
                    <div className="flex items-center gap-2 sm:gap-3 px-2 sm:px-5 py-2.5 sm:py-4 min-w-0">
                      <div className={`shrink-0 flex items-center justify-center w-8 h-8 sm:w-10 sm:h-10 rounded-xl ${enabled ? "bg-brand-icon/10 text-brand-icon" : "bg-muted text-muted-foreground"}`}>
                        {spec.id === "in-app" ? <Bell className="w-4 h-4" /> : <MessageCircle className="w-4 h-4" />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-bold text-foreground">{spec.label}</span>
                          {enabled && spec.id !== "in-app" && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]">
                              <Check className="w-2.5 h-2.5" /> on
                              {targets.length > 1 && <span className="ml-0.5">· {targets.length}</span>}
                            </span>
                          )}
                          {spec.id === "in-app" && (
                            <span className="text-[11px] text-muted-foreground">always on</span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-snug truncate">
                          {enabled && targets.length === 0 ? "" : spec.blurb}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
                        {enabled && spec.id !== "in-app" && (
                          <button
                            onClick={() => void testChannel(spec.id)}
                            disabled={state === "testing"}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer transition-colors"
                            title="Send a test notification to all configured targets"
                          >
                            {state === "ok" ? <Check className="w-3 h-3 text-[hsl(var(--status-done))]" /> :
                             state === "fail" ? <AlertTriangle className="w-3 h-3 text-destructive" /> :
                             <Send className="w-3 h-3" />}
                            <span className="hidden sm:inline">{state === "testing" ? "Testing…" : state === "ok" ? "Test sent" : state === "fail" ? "Failed" : "Test"}</span>
                          </button>
                        )}
                        {spec.id !== "in-app" && (
                          enabled ? (
                            <button
                              onClick={() => void disableChannel(spec.id)}
                              className="inline-flex items-center gap-1 rounded-full border border-border px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-muted-foreground hover:text-destructive hover:border-destructive/40 cursor-pointer transition-colors"
                              title="Turn off -- removes all targets for this channel"
                            >
                              <Power className="w-3 h-3" />
                              Off
                            </button>
                          ) : (
                            <button
                              onClick={() => setExpandedId(isExpanded ? null : spec.id)}
                              className="inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-semibold hover:bg-primary/90 cursor-pointer transition-colors"
                            >
                              Turn on
                              <ChevronDown className={`w-3 h-3 transition-transform ${isExpanded ? "rotate-180" : ""}`} />
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {/* Channel-level test error (no target tag) */}
                    {enabled && state === "fail" && testError[spec.id] && !Object.keys(perTarget).length && (
                      <p className="px-5 pb-4 text-[11px] text-destructive">{testError[spec.id]}</p>
                    )}

                    {/* Target rows -- listed when the channel is enabled */}
                    {enabled && spec.id !== "in-app" && targets.length > 0 && (
                      <div className="px-5 pb-4 space-y-1.5">
                        {targets.map((t, i) => {
                          const { label, key } = targetLabel(spec, t, i);
                          const err = perTarget[key];
                          const primary = spec.fields[0] ? t[spec.fields[0].key] : undefined;
                          return (
                            <div
                              key={`${spec.id}-${i}-${label}`}
                              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs ${
                                err ? "border-destructive/30 bg-destructive/10" : "border-border bg-muted/30"
                              }`}
                            >
                              <span className="font-semibold text-foreground">{label}</span>
                              {primary && primary !== label && (
                                <span className="font-mono text-[11px] text-muted-foreground truncate">{primary}</span>
                              )}
                              {err && (
                                <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-destructive">
                                  <AlertTriangle className="w-3 h-3" />
                                  {err}
                                </span>
                              )}
                              <span className="flex-1" />
                              <button
                                onClick={() => void removeTarget(spec.id, i)}
                                className="text-[11px] text-muted-foreground hover:text-destructive cursor-pointer"
                                title="Remove this target"
                              >
                                Remove
                              </button>
                            </div>
                          );
                        })}
                        <button
                          onClick={() => setExpandedId(isExpanded ? null : spec.id)}
                          className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer transition-colors"
                        >
                          + Add another {spec.label.toLowerCase()}
                        </button>
                      </div>
                    )}

                    {/* Add-target form -- shown when "Turn on" (disabled channel) OR "Add another" (enabled) */}
                    {isExpanded && spec.id !== "in-app" && (
                      <div className="px-5 pb-4 pt-3 border-t border-border space-y-3">
                        {spec.id === "whatsapp" && (
                          <p className="text-xs text-[hsl(var(--status-warn))]">
                            WhatsApp needs the channel connected first. Ask an agent to run the <span className="font-mono">whatsapp-connect</span> skill, then come back here to set your JID.
                          </p>
                        )}
                        {spec.fields.map((f) => (
                          <div key={f.key}>
                            <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                              {f.label}
                              {f.optional && <span className="ml-1 opacity-60 normal-case">(optional)</span>}
                            </label>
                            <input
                              type="text"
                              placeholder={f.placeholder}
                              value={draftFor(spec.id)[f.key] ?? ""}
                              onChange={(e) => updateDraft(spec.id, f.key, e.target.value)}
                              className="w-full mt-1.5 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
                            />
                          </div>
                        ))}
                        {/* Optional label so the operator can tell multiple targets apart */}
                        {enabled && (
                          <div>
                            <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                              Label <span className="ml-1 opacity-60 normal-case">(optional — e.g. &ldquo;personal&rdquo;, &ldquo;work&rdquo;)</span>
                            </label>
                            <input
                              type="text"
                              placeholder="e.g. personal"
                              value={draftFor(spec.id).label ?? ""}
                              onChange={(e) => updateDraft(spec.id, "label", e.target.value)}
                              className="w-full mt-1.5 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
                            />
                          </div>
                        )}
                        <div className="flex items-center justify-end gap-2 pt-1">
                          <button
                            onClick={() => { setExpandedId(null); setDrafts((p) => { const n = { ...p }; delete n[spec.id]; return n; }); }}
                            className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer px-3 py-1.5"
                          >
                            Cancel
                          </button>
                          <button
                            onClick={() => void addTarget(spec)}
                            className="inline-flex items-center gap-1 rounded-full bg-primary text-primary-foreground px-4 py-2 text-xs font-semibold hover:bg-primary/90 cursor-pointer transition-colors"
                          >
                            {enabled ? "Add" : "Save and turn on"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </section>
          )}

          {/* Tab 3: history */}
          {activeTab === "history" && (
            <section className="!mt-6">
              <div className="flex items-center justify-between mb-6">
                <p className="text-sm text-muted-foreground max-w-2xl">Last 50 asks the operator has received.</p>
                <button onClick={() => void refreshHistory()} className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer">Refresh</button>
              </div>
              {history.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border bg-card">
                  <EmptyState
                    icon={History}
                    title="No alerts yet"
                    description="Operator asks will show up here once your agents or flows need something from you."
                  />
                </div>
              ) : (
                <div className="rounded-lg border border-border bg-card overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50">
                      <tr>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">When</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Question</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Result</th>
                        <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Via</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.slice(0, 50).map((r) => (
                        <tr key={r.id} className="border-t border-border hover:bg-muted/30 transition-colors">
                          <td className="px-4 py-3 text-muted-foreground whitespace-nowrap text-xs">{new Date(r.createdAt).toLocaleString()}</td>
                          <td className="px-4 py-3 text-foreground truncate max-w-[24rem] text-xs" title={r.question}>{r.question}</td>
                          <td className="px-4 py-3">
                            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                              r.status === "answered" ? "bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]" :
                              r.status === "timed_out" ? "bg-[hsl(var(--status-warn))/0.12] text-[hsl(var(--status-warn))]" :
                              "bg-muted text-muted-foreground"
                            }`}>
                              {r.status === "answered" ? "replied" : r.status === "timed_out" ? "timed out" : r.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-muted-foreground text-xs">{r.answeredVia ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </>
      )}
      </div>
    </PageShell>
  );
}

function PendingRow({
  request,
  onRespond,
  onCancel,
}: {
  request: OperatorRequest;
  onRespond: (answer: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onRespond(text);
      setDraft("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rounded-xl border border-[hsl(var(--status-warn))/0.25] bg-card p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground whitespace-pre-wrap break-words leading-relaxed">{request.question}</p>
          <p className="text-[11px] text-muted-foreground mt-1.5">
            from {request.source.kind} · {new Date(request.createdAt).toLocaleString()}
          </p>
        </div>
        <button
          onClick={() => void onCancel()}
          className="shrink-0 text-xs font-semibold text-muted-foreground hover:text-destructive cursor-pointer"
        >
          Dismiss
        </button>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }}
          placeholder="Type your reply…"
          className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
          disabled={sending}
        />
        <button
          onClick={() => void submit()}
          disabled={sending || !draft.trim()}
          className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-primary text-primary-foreground px-4 py-2 text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 cursor-pointer transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
          Reply
        </button>
      </div>
    </div>
  );
}
