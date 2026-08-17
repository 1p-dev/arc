import { useCallback, useEffect, useMemo, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { Copy, Trash2, RefreshCw, ExternalLink, ShieldCheck, ShieldOff, Webhook } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// flow_trigger / one_shot / consumer are the legacy Flowdown surfaces; notify /
// agent_turn are the gateway /hooks endpoints surfaced via the unified registry
// (Plan 04). "wake" built-ins report as agent_turn.
type WebhookKind = "one_shot" | "flow_trigger" | "consumer" | "notify" | "agent_turn";

type WebhookEntry = {
  kind: WebhookKind;
  name: string;
  url: string;
  createdAt: number;
  lastFiredAt: number | null;
  fireCount: number;
  signed: boolean;
  revocable: boolean;
  // unified-registry rows (notify / agent_turn) only:
  id?: string;
  enabled?: boolean;
  source?: string;
  lastError?: string | null;
  // one-shot only:
  runId?: string;
  correlationId?: string;
  expiresAt?: number;
  contentTypes?: string[];
  maxBytes?: number;
  ipAllowlist?: string[] | null;
  // flow trigger only:
  flowName?: string;
  flowPath?: string;
  workspaceId?: string;
  subscriptionId?: string;
  signingSecretEnv?: string | null;
  signingHeader?: string | null;
  signingAlgorithm?: string | null;
  // consumer only:
  consumer?: { kind: "callback"; id: string } | { kind: "event"; topic: string };
  ownerTag?: string | null;
};

// Row shape of the unified-registry `endpoints` array from webhook.list (Plan 04).
type EndpointListRow = {
  id: string;
  name: string;
  url: string;
  kind: WebhookKind;
  source: string;
  owner: string | null;
  creator: string | null;
  auth?: { mode?: string; signingHeader?: string | null };
  enabled: boolean;
  fireCount: number;
  lastFiredAt: number | null;
  lastError: string | null;
  createdAt: number;
  expiresAt: number | null;
  revocable: boolean;
};

type WebhookListPayload = {
  publicUrl: string | null;
  counts: { oneShot: number; flowTrigger: number; consumer: number; endpoint?: number };
  oneShots: WebhookEntry[];
  flowTriggers: WebhookEntry[];
  consumers: WebhookEntry[];
  // Present on newer gateways; absent on older ones (back-compat).
  endpoints?: EndpointListRow[];
};

/** Map a unified-registry row to the table's WebhookEntry shape. */
function endpointToEntry(e: EndpointListRow): WebhookEntry {
  return {
    kind: e.kind,
    name: e.name,
    url: e.url,
    createdAt: e.createdAt,
    lastFiredAt: e.lastFiredAt,
    fireCount: e.fireCount,
    signed: e.auth?.mode === "hmac",
    signingHeader: e.auth?.signingHeader ?? null,
    id: e.id,
    enabled: e.enabled,
    // Config-source rows are disabled (override), not revoked -- the reconcile
    // would re-add a revoked config row. Agent/runtime rows are revocable.
    revocable: e.revocable && e.source !== "config",
    source: e.source,
    lastError: e.lastError,
    ownerTag: e.owner ?? e.creator ?? e.source,
  };
}

const REGISTRY_KINDS: ReadonlySet<WebhookKind> = new Set(["notify", "agent_turn"]);

type Capabilities = { webhooks: { available: boolean; reason?: string } };

// ---------------------------------------------------------------------------
// Gateway helper (same shape as Contacts.tsx)
// ---------------------------------------------------------------------------

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const msg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  throw new Error(msg);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const WEBHOOKS_ASSIST_DEF = defineAssist({
  id: "manage-webhooks",
  title: "Webhooks",
  coverage: {
    level: "info",
    notes:
      "The page lists and revokes inbound webhook endpoints; creating one is done by asking the agent.",
  },
  summary:
    "The Webhooks page: inbound webhook endpoints that let an outside system trigger an agent turn, a " +
    "flow, a one-shot run, or a consumer. Each row shows its URL, whether it is signed, and its fire " +
    "count. There is no create form by design -- ask me to make one and I will mint it and hand back " +
    "the URL.",
  context:
    "The `webhooks` skill covers how inbound webhooks work and how they map to flows and triggers " +
    "(one_shot / flow_trigger / consumer kinds). Creating an endpoint is an agent action via the " +
    "`webhook` tool, which owns naming, path-as-secret auth, expiry and the delivery abuse guard; this " +
    "page is the list-and-revoke surface for what exists. Wiring a webhook to a flow lives in that " +
    "skill and the `flow-router` skill. Endpoints answer on `/webhooks/<name>`; hand out that URL and " +
    "not `hooks.path`, which tenant ingress does not route. Inbound webhooks also have to be switched " +
    "on (`hooks.enabled`) or nothing will accept a request -- the page says so when they are off, and " +
    "an owner agent can switch them on itself.",
  panel: {
    autoOpen: true,
    title: "Webhooks",
    placeholder: "Ask about webhooks…",
  },
});

export default function Webhooks() {
  useAssistDefinition(WEBHOOKS_ASSIST_DEF, "page");
  const gw = useGateway();

  const [data, setData] = useState<WebhookListPayload | null>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<"all" | WebhookKind>("all");
  const [search, setSearch] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [list, cap] = await Promise.all([
        gwCall<WebhookListPayload>(gw, "webhook.list"),
        gwCall<{ capabilities: Capabilities }>(gw, "flow.runtime.capabilities").then((r) => r.capabilities).catch(() => null),
      ]);
      setData(list);
      setCaps(cap);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [gw]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const id = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const allEntries = useMemo<WebhookEntry[]>(() => {
    if (!data) return [];
    return [
      ...data.oneShots,
      ...data.flowTriggers,
      ...data.consumers,
      // Unified-registry rows (gateway /hooks notify/agent_turn) -- absent on
      // older gateways; legacy arrays above never overlap these (different stores).
      ...(data.endpoints ?? []).map(endpointToEntry),
    ];
  }, [data]);

  const kindCounts = useMemo(() => {
    const c: Record<WebhookKind, number> = {
      one_shot: 0, flow_trigger: 0, consumer: 0, notify: 0, agent_turn: 0,
    };
    for (const r of allEntries) c[r.kind] = (c[r.kind] ?? 0) + 1;
    return c;
  }, [allEntries]);

  const rows = useMemo(() => {
    const byKind = filter === "all" ? allEntries : allEntries.filter((r) => r.kind === filter);
    if (!search) return byKind;
    const q = search.toLowerCase();
    return byKind.filter((r) =>
      r.name.toLowerCase().includes(q) ||
      r.url.toLowerCase().includes(q) ||
      (r.flowName?.toLowerCase().includes(q) ?? false) ||
      (r.ownerTag?.toLowerCase().includes(q) ?? false),
    );
  }, [allEntries, filter, search]);

  const revoke = useCallback(async (entry: WebhookEntry) => {
    if (!entry.revocable) return;
    const ok = window.confirm(
      entry.kind === "one_shot"
        ? `Revoke one-shot webhook "${entry.name}"? Future POSTs to this URL will return 404.`
        : entry.kind === "consumer"
          ? `Revoke consumer subscription "${entry.name}"? It stops firing until something re-registers it.`
          : `Revoke webhook "${entry.name}"? Future POSTs to this URL stop being handled.`,
    );
    if (!ok) return;
    try {
      if (entry.kind === "one_shot") {
        await gwCall(gw, "webhook.revoke", { name: entry.name, reason: "explicit" });
      } else if (entry.kind === "consumer") {
        if (!entry.subscriptionId) throw new Error("consumer has no subscription id");
        await gwCall(gw, "webhook.consumer.revoke", { id: entry.subscriptionId });
      } else {
        // notify / agent_turn registry rows revoke by id.
        if (!entry.id) throw new Error("endpoint has no id");
        await gwCall(gw, "webhook.endpoint.revoke", { id: entry.id, reason: "explicit" });
      }
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [gw, refresh]);

  // Enable/disable a unified-registry row. For config-declared hooks this writes
  // a DB override that survives the next config reconcile (so the operator's
  // "off" sticks without editing openclaw.json).
  const setEnabled = useCallback(async (entry: WebhookEntry, enabled: boolean) => {
    if (!entry.id) return;
    try {
      await gwCall(gw, "webhook.setEnabled", { id: entry.id, enabled });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [gw, refresh]);

  const copy = useCallback((text: string) => {
    void navigator.clipboard.writeText(text).catch(() => {
      // older browsers / insecure context — fall back to a prompt the
      // user can manually copy from
      window.prompt("Copy this URL:", text);
    });
  }, []);

  return (
    <PageShell padding="p-0">
      <div className="flex flex-col gap-6 px-[var(--page-gutter)] py-4 md:py-6">
        <PageHeader
          icon={Webhook}
          title="Webhooks"
          titleAction={(
            <AssistExplainButton
              prompt="Explain webhooks: what an inbound webhook is for, what happens when one fires, and how I keep it from being triggered by anyone."
              title="Ask Easy Support about webhooks"
            />
          )}
          description="Public endpoints other services can call to trigger your agents. Manage active webhooks and their bindings."
        />

        {error && (() => {
          const isMissingMethod = /unknown method:/i.test(error);
          const title = isMissingMethod ? "Gateway plugin not loaded" : "Couldn't reach the gateway";
          const detail = isMissingMethod
            ? "The Easy plugin (where Webhooks lives) isn't loaded on your gateway. Restart the gateway from the Easy repo to enable this page."
            : error;
          return (
            <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-4 py-3 flex items-start gap-3">
              <span className="inline-flex w-5 h-5 rounded-full bg-[hsl(var(--status-warn)/0.15)] items-center justify-center text-[hsl(var(--status-warn))] text-xs font-bold shrink-0 mt-0.5">!</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-foreground">{title}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{detail}</div>
              </div>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer shrink-0 px-2 py-1 rounded-full hover:bg-[hsl(var(--status-warn)/0.12)] transition-colors"
              >
                Dismiss
              </button>
            </div>
          );
        })()}

        {caps && !caps.webhooks.available && (
          <div className="rounded-md border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-3 py-3 text-sm text-foreground">
            <div className="font-medium mb-1">Webhooks are not available on this gateway.</div>
            <div className="text-xs">{caps.webhooks.reason}</div>
          </div>
        )}

        {caps?.webhooks.available && data?.publicUrl && (
          <div className="rounded-md border border-[hsl(var(--status-done)/0.3)] bg-[hsl(var(--status-done)/0.08)] px-3 py-2 text-sm text-foreground">
            Webhook ingress is live at <code className="font-mono">{data.publicUrl}/webhooks/&lt;name&gt;</code>
          </div>
        )}

        {/* There is no create form by design: minting an endpoint is an agent action
            (the `webhook` tool owns naming, path-as-secret auth, expiry and the
            delivery abuse guard). Operators went looking for a button and concluded
            the feature was broken, so the page says where creation actually lives. */}
        <div className="text-xs text-muted-foreground">
          To add a webhook, ask your agent for one — for example “create an agent-turn webhook
          pointing at the main agent”. It mints the URL and hands it back. This page is for
          seeing and revoking what exists.
        </div>

        {/* Two-row toolbar: filter pills + refresh on top, full-width search
            below. Refresh sits alongside the pills (where it can always be
            reached at a glance) instead of being pushed down to its own row
            on mobile when the search input couldn't fit. */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            {/* Individual rounded-full pills, same geometry as the Memories /
                Agents tab strips so the app feels visually consistent. The
                outer container scrolls horizontally only when the four
                labels don't fit. */}
            <div className="flex flex-1 min-w-0 items-center gap-1.5 sm:gap-2 overflow-x-auto scrollbar-none">
              {(["all", "notify", "agent_turn", "flow_trigger", "one_shot", "consumer"] as const).map((k) => (
                <button
                  key={k}
                  onClick={() => setFilter(k)}
                  className={`shrink-0 inline-flex items-center gap-1 sm:gap-1.5 rounded-full px-2 sm:px-3 py-1 sm:py-1.5 text-xs sm:text-[13px] font-medium transition-colors whitespace-nowrap ${
                    filter === k
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  {labelForKind(k)}
                  {data && k !== "all" && (
                    <span className={`text-[10px] sm:text-[11px] tabular-nums ${filter === k ? "text-primary-foreground/70" : "text-muted-foreground/50"}`}>
                      {kindCounts[k]}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <button
              onClick={refresh}
              disabled={loading}
              className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-2.5 sm:px-3 py-1 sm:py-1.5 text-xs sm:text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 transition-colors"
              title="Refresh"
            >
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, URL, flow, owner..."
            className="w-full rounded-md border border-slate-200 px-3 py-1.5 text-sm"
          />
        </div>

        {rows.length === 0 && !loading && (
          <div className="rounded-lg border border-border bg-card shadow-sm">
            <EmptyState
              icon={Webhook}
              title="No active webhooks"
              description="Flows with webhook triggers and per-run one-shot registrations will appear here once they exist."
            />
          </div>
        )}

        {/* Hide the table entirely when there are no rows — its 9-column
            header otherwise bleeds past the viewport on mobile and reads
            as a broken page. When rows exist, the wrapper scrolls
            horizontally instead of clipping. */}
        <div className={`overflow-x-auto rounded-lg border border-border bg-card shadow-sm ${rows.length === 0 ? "hidden" : ""}`}>
          <table className="w-full text-sm min-w-[720px]">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2 font-medium">Kind</th>
                <th className="px-3 py-2 font-medium">Name</th>
                <th className="px-3 py-2 font-medium">URL</th>
                <th className="px-3 py-2 font-medium">Owner</th>
                <th className="px-3 py-2 font-medium">Auth</th>
                <th className="px-3 py-2 font-medium text-right">Fires</th>
                <th className="px-3 py-2 font-medium">Last fired</th>
                <th className="px-3 py-2 font-medium">Created / expires</th>
                <th className="px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                // Right-click menu mirroring the inline actions cell: the
                // enable pill becomes a checkbox item, revoke keeps its
                // window.confirm, and non-revocable rows explain themselves
                // via a disabled item's hint.
                const rowActions: RowAction[] = [];
                if (REGISTRY_KINDS.has(r.kind) && r.id) {
                  rowActions.push({
                    key: "enabled",
                    label: "Enabled",
                    checked: r.enabled !== false,
                    onSelect: () => void setEnabled(r, r.enabled === false),
                  });
                }
                if (r.revocable) {
                  rowActions.push({
                    key: "revoke",
                    label: "Revoke",
                    icon: Trash2,
                    destructive: true,
                    separatorBefore: rowActions.length > 0,
                    onSelect: () => void revoke(r),
                  });
                } else if (r.kind === "flow_trigger" || r.source === "config") {
                  rowActions.push({
                    key: "revoke",
                    label: "Revoke",
                    icon: Trash2,
                    disabled: true,
                    hint: r.kind === "flow_trigger" ? "flow-owned" : "config",
                    separatorBefore: rowActions.length > 0,
                    onSelect: () => {},
                  });
                }
                return (
                <RowActionsContextMenu key={`${r.kind}:${r.name}:${r.subscriptionId ?? r.correlationId ?? r.runId ?? r.url}`} items={rowActions}>
                <tr className="border-t border-slate-100">
                  <td className="px-3 py-2">
                    <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium border ${KIND_BADGE[r.kind]}`}>
                      {labelForKind(r.kind)}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{r.name}</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1.5">
                      <code className="font-mono text-xs text-slate-600 truncate max-w-[280px]" title={r.url}>{r.url}</code>
                      <button
                        onClick={() => copy(r.url)}
                        className="text-slate-400 hover:text-slate-700"
                        title="Copy URL"
                      >
                        <Copy size={14} />
                      </button>
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-slate-400 hover:text-slate-700"
                        title="Open in new tab (GET returns 200 hint)"
                      >
                        <ExternalLink size={14} />
                      </a>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-600">
                    {r.kind === "flow_trigger" && r.flowName}
                    {r.kind === "one_shot" && (r.runId ? <span className="font-mono">run:{shortId(r.runId)}</span> : null)}
                    {r.kind === "consumer" && (r.ownerTag || (r.consumer ? renderConsumer(r.consumer) : null))}
                    {(r.kind === "notify" || r.kind === "agent_turn") && (r.ownerTag ?? r.source ?? null)}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {r.signed ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700">
                        <ShieldCheck size={14} /> HMAC
                        {r.signingHeader && <span className="text-slate-400 font-mono">{r.signingHeader}</span>}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-slate-400">
                        <ShieldOff size={14} /> path-as-secret
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.fireCount}</td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    <div>{r.lastFiredAt ? relativeTime(r.lastFiredAt) : "never"}</div>
                    {r.lastError && (
                      <div className="text-red-500 truncate max-w-[160px]" title={r.lastError}>
                        error: {r.lastError}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    <div>created {relativeTime(r.createdAt)}</div>
                    {r.expiresAt && (
                      <div className={r.expiresAt - Date.now() < 60_000 ? "text-amber-600" : ""}>
                        expires {relativeTime(r.expiresAt)}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="inline-flex items-center gap-2 justify-end">
                      {REGISTRY_KINDS.has(r.kind) && r.id && (
                        <button
                          onClick={() => setEnabled(r, r.enabled === false)}
                          className={`text-xs font-medium rounded-full px-2 py-0.5 border transition-colors ${
                            r.enabled === false
                              ? "border-slate-300 text-slate-500 hover:bg-slate-100"
                              : "border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                          }`}
                          title={r.enabled === false ? "Enable this endpoint" : "Disable this endpoint (stops handling POSTs)"}
                        >
                          {r.enabled === false ? "Disabled" : "On"}
                        </button>
                      )}
                      {r.revocable && (
                        <button
                          onClick={() => revoke(r)}
                          className="text-red-500 hover:text-red-700"
                          title="Revoke"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                      {!r.revocable && r.kind === "flow_trigger" && (
                        <span className="text-xs text-slate-400" title="Owned by flow.build lifecycle — remove the flow to revoke">
                          flow-owned
                        </span>
                      )}
                      {!r.revocable && r.source === "config" && (
                        <span className="text-xs text-slate-400" title="Declared in hooks.mappings — disable here (a DB override that survives reload) or edit config to remove">
                          config
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
                </RowActionsContextMenu>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="text-xs text-slate-500 leading-relaxed">
          <p className="font-medium text-slate-700 mb-1">About the kinds</p>
          <ul className="list-disc list-inside space-y-1 pl-1">
            <li><span className="font-medium text-slate-700">notify</span>: a gateway <code className="font-mono">/webhooks/&lt;name&gt;</code> POST that renders a message and delivers it straight to a channel — no agent turn, no flow. Minted by the <code className="font-mono">webhook</code> tool or declared in <code className="font-mono">hooks.mappings</code>.</li>
            <li><span className="font-medium text-slate-700">agent turn</span>: a gateway <code className="font-mono">/webhooks</code> endpoint (the built-in <code className="font-mono">wake</code>/<code className="font-mono">agent</code>, a minted one, or a mapping) that runs an isolated agent turn on the payload.</li>
            <li><span className="font-medium text-slate-700">one-shot</span>: per-run URL minted by <code className="font-mono">rt.webhook.register()</code> from inside a flow. Dies after one POST or expiry, whichever comes first.</li>
            <li><span className="font-medium text-slate-700">flow trigger</span>: persistent URL declared in a flow's <code className="font-mono">## Trigger</code>. Every POST starts a new flow run. Owned by <code className="font-mono">flow.build</code> — remove the flow to revoke.</li>
            <li><span className="font-medium text-slate-700">consumer</span>: non-flow callback or event-topic registered by another plugin / subsystem. Lifecycle owned by whatever subsystem registered it.</li>
          </ul>
        </div>
      </div>
    </PageShell>
  );
}

const KIND_BADGE: Record<WebhookKind, string> = {
  one_shot:     "bg-blue-100 text-blue-700 border-blue-200",
  flow_trigger: "bg-emerald-100 text-emerald-700 border-emerald-200",
  consumer:     "bg-violet-100 text-violet-700 border-violet-200",
  notify:       "bg-amber-100 text-amber-700 border-amber-200",
  agent_turn:   "bg-sky-100 text-sky-700 border-sky-200",
};

function labelForKind(k: "all" | WebhookKind): string {
  switch (k) {
    case "all":          return "All";
    case "one_shot":     return "One-shot";
    case "flow_trigger": return "Flow trigger";
    case "consumer":     return "Consumer";
    case "notify":       return "Notify";
    case "agent_turn":   return "Agent turn";
  }
}

function shortId(s: string): string {
  return s.length > 12 ? s.slice(0, 10) + "…" : s;
}

function renderConsumer(c: WebhookEntry["consumer"]): string {
  if (!c) return "";
  if (c.kind === "callback") return `callback:${c.id}`;
  return `topic:${c.topic}`;
}

function relativeTime(ts: number): string {
  const diff = ts - Date.now();
  const past = diff < 0;
  const abs = Math.abs(diff);
  const minutes = Math.floor(abs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  let v: string;
  if (abs < 60_000)      v = `${Math.floor(abs / 1000)}s`;
  else if (minutes < 60) v = `${minutes}m`;
  else if (hours < 48)   v = `${hours}h`;
  else                   v = `${days}d`;
  return past ? `${v} ago` : `in ${v}`;
}
