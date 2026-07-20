import { useCallback, useEffect, useMemo, useState } from "react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ChevronDown, Copy, KeyRound, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";

// ---------------------------------------------------------------------------
// Types (gateway apikeys.* / endpoints.list payloads)
// ---------------------------------------------------------------------------

type ApiKeyRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  useCount: number;
};

type EndpointDescriptor = {
  id: "openai" | "anthropic";
  label: string;
  basePath: string;
  completionsPath: string;
  modelsPath: string;
  scope: string;
  enabled: boolean;
  modelCount: number;
};

type KeyStatus = "active" | "revoked" | "expired";

type ExpiryPreset = "never" | "7d" | "30d" | "90d" | "custom";

// ---------------------------------------------------------------------------
// Gateway helper (same shape as Webhooks.tsx)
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
// Helpers
// ---------------------------------------------------------------------------

function keyStatus(k: ApiKeyRecord): KeyStatus {
  if (k.revokedAt) return "revoked";
  if (k.expiresAt !== null && k.expiresAt <= Date.now()) return "expired";
  return "active";
}

function relTime(ms: number): string {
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

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * Base URL to paste into SDKs and agent CLIs. OpenAI clients expect the /v1
 * suffix on their baseURL; Anthropic clients append /v1 themselves, so the
 * suffix is stripped for them. Raw HTTP callers use the full paths instead.
 */
function sdkBaseUrlFor(ep: EndpointDescriptor, origin: string): string {
  return `${origin}${ep.id === "anthropic" ? ep.basePath.replace(/\/v1\/?$/, "") : ep.basePath}`;
}

/** Env var most coding agents read their base URL from (for the hint line). */
function baseUrlEnvVar(ep: EndpointDescriptor): string {
  return ep.id === "anthropic" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL";
}

function buildQuickstart(ep: EndpointDescriptor, origin: string): { curl: string; sdkLabel: string; sdk: string; agents: string; note?: string } {
  if (ep.id === "anthropic") {
    return {
      curl: [
        `curl ${origin}${ep.completionsPath} \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -H "Authorization: Bearer ek_..." \\`,
        `  -H "anthropic-version: 2023-06-01" \\`,
        `  -d '{`,
        `    "model": "<model>",`,
        `    "max_tokens": 1024,`,
        `    "messages": [{ "role": "user", "content": "Hello" }]`,
        `  }'`,
      ].join("\n"),
      sdkLabel: "Anthropic SDK",
      sdk: [
        `import Anthropic from "@anthropic-ai/sdk";`,
        ``,
        `const client = new Anthropic({`,
        `  baseURL: "${sdkBaseUrlFor(ep, origin)}",`,
        `  apiKey: "ek_...",`,
        `});`,
      ].join("\n"),
      agents: [
        `# Claude Code and Anthropic-native agents:`,
        `export ANTHROPIC_BASE_URL="${sdkBaseUrlFor(ep, origin)}"`,
        `export ANTHROPIC_AUTH_TOKEN="ek_..."`,
        `export ANTHROPIC_MODEL="<model>"   # an id from the models list above`,
      ].join("\n"),
      note: "Anthropic clients may also send the key as the x-api-key header instead of Authorization: Bearer.",
    };
  }
  return {
    curl: [
      `curl ${origin}${ep.completionsPath} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "Authorization: Bearer ek_..." \\`,
      `  -d '{`,
      `    "model": "<model>",`,
      `    "messages": [{ "role": "user", "content": "Hello" }]`,
      `  }'`,
    ].join("\n"),
    sdkLabel: "OpenAI SDK",
    sdk: [
      `import OpenAI from "openai";`,
      ``,
      `const client = new OpenAI({`,
      `  baseURL: "${sdkBaseUrlFor(ep, origin)}",`,
      `  apiKey: "ek_...",`,
      `});`,
    ].join("\n"),
    agents: [
      `# Codex CLI, Aider, Roo Code, Cline and other OpenAI-compatible agents:`,
      `export OPENAI_BASE_URL="${sdkBaseUrlFor(ep, origin)}"`,
      `export OPENAI_API_KEY="ek_..."`,
      `# GUI tools: paste the base URL and key into the app's provider settings instead.`,
    ].join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Site assist
// ---------------------------------------------------------------------------

const ENDPOINTS_ASSIST_DEF = defineAssist({
  id: "endpoints",
  title: "LLM Endpoints",
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain the endpoints, quickstarts and keys. Creating and revoking keys is an " +
      "operator-only security action -- no agent tool is wired for it.",
  },
  summary:
    "The LLM Endpoints page: the OpenAI-compatible and Anthropic-compatible HTTP endpoints that let external " +
    "apps call this instance's models directly, plus the access keys those apps authenticate with. Each " +
    "endpoint card shows its base URL for SDKs and agents (with the matching env var name), the raw endpoint " +
    "paths, how many models it serves, and a copy-paste quickstart; the table below " +
    "manages the keys (create, expiry, revoke).",
  context:
    "The `models-providers` skill covers how the proxy endpoints map protocols to models and what the " +
    "completions access grants. Key creation and revocation are deliberate operator security actions; " +
    "explain and guide, but leave the clicks to the operator.",
  panel: {
    title: "LLM Endpoints",
    placeholder: "Ask about endpoints and API keys…",
  },
});

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Endpoints() {
  useAssistDefinition(ENDPOINTS_ASSIST_DEF, "page");
  const gw = useGateway();

  const [endpoints, setEndpoints] = useState<EndpointDescriptor[] | null>(null);
  const [keys, setKeys] = useState<ApiKeyRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customExpiry, setCustomExpiry] = useState("");
  const [creating, setCreating] = useState(false);
  // The plaintext key is returned exactly once by the gateway. It lives in
  // state only while the show-once dialog is open and is cleared on close.
  const [createdKey, setCreatedKey] = useState<{ name: string; token: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);

  const origin = gw.httpBaseUrl || "";

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [eps, ks] = await Promise.all([
        gwCall<{ endpoints: EndpointDescriptor[] }>(gw, "endpoints.list"),
        gwCall<{ keys: ApiKeyRecord[] }>(gw, "apikeys.list"),
      ]);
      setEndpoints(Array.isArray(eps.endpoints) ? eps.endpoints : []);
      setKeys(Array.isArray(ks.keys) ? ks.keys : []);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [gw]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Live refresh: the gateway broadcasts apikeys.changed after create/revoke
  // (covers changes made from other sessions too).
  useEffect(() => {
    return gw.on("apikeys.changed", () => { void refresh(true); });
  }, [gw, refresh]);

  const copy = useCallback((text: string, label: string) => {
    navigator.clipboard.writeText(text)
      .then(() => toast.success(label))
      .catch(() => {
        // older browsers / insecure context — fall back to a prompt the
        // user can manually copy from
        window.prompt("Copy this:", text);
      });
  }, []);

  const computeExpiresAt = useCallback((): number | null => {
    if (expiryPreset === "never") return null;
    if (expiryPreset === "custom") {
      const ms = customExpiry ? new Date(customExpiry).getTime() : NaN;
      if (!Number.isFinite(ms)) throw new Error("Pick an expiry date and time.");
      if (ms <= Date.now()) throw new Error("Expiry must be in the future.");
      return ms;
    }
    const days = { "7d": 7, "30d": 30, "90d": 90 }[expiryPreset];
    return Date.now() + days * 86_400_000;
  }, [expiryPreset, customExpiry]);

  const createKey = useCallback(async () => {
    const name = keyName.trim();
    if (!name || creating) return;
    setCreating(true);
    try {
      const expiresAt = computeExpiresAt();
      const res = await gwCall<{ record: ApiKeyRecord; token: string }>(gw, "apikeys.create", {
        name,
        scopes: ["completions"],
        expiresAt,
      });
      setCreateOpen(false);
      setKeyName("");
      setExpiryPreset("never");
      setCustomExpiry("");
      setCreatedKey({ name: res.record.name, token: res.token });
      void refresh(true);
    } catch (e) {
      toast.error(`Couldn't create the key: ${(e as Error).message}`);
    } finally {
      setCreating(false);
    }
  }, [gw, keyName, creating, computeExpiresAt, refresh]);

  const revokeKey = useCallback(async () => {
    if (!revokeTarget || revoking) return;
    setRevoking(true);
    try {
      await gwCall(gw, "apikeys.revoke", { id: revokeTarget.id });
      toast.success(`Key "${revokeTarget.name}" revoked`);
      setRevokeTarget(null);
      void refresh(true);
    } catch (e) {
      toast.error(`Couldn't revoke the key: ${(e as Error).message}`);
    } finally {
      setRevoking(false);
    }
  }, [gw, revokeTarget, revoking, refresh]);

  // Active keys first, then expired, then revoked; newest first within each.
  const sortedKeys = useMemo(() => {
    const order: Record<KeyStatus, number> = { active: 0, expired: 1, revoked: 2 };
    return [...(keys ?? [])].sort(
      (a, b) => order[keyStatus(a)] - order[keyStatus(b)] || b.createdAt - a.createdAt,
    );
  }, [keys]);

  const missingMethod = error !== null && /unknown method/i.test(error);

  return (
    <PageShell maxWidth="full" padding="p-0">
      <div className="flex flex-col gap-6 p-4 md:p-6">
        <PageHeader
          icon={KeyRound}
          title="LLM Endpoints"
          description="API endpoints and access keys for calling Easy models from external apps."
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refresh()}
              disabled={loading}
            >
              <RefreshCw className={loading ? "animate-spin" : ""} />
              Refresh
            </Button>
          }
        />

        {missingMethod ? (
          <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-4 py-3">
            <div className="text-sm font-semibold text-foreground">Your gateway doesn't support endpoints yet</div>
            <div className="text-xs text-muted-foreground mt-0.5">
              This page needs a newer version of the Easy gateway. Update the gateway, then reload this page.
            </div>
          </div>
        ) : error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-foreground">Couldn't load endpoints</div>
              <div className="text-xs text-muted-foreground mt-0.5">{error}</div>
            </div>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()}>
              Try again
            </Button>
          </div>
        ) : null}

        {!missingMethod && (
          <>
            {/* Endpoint cards -- genuinely heterogeneous per-protocol panels,
                so cards are warranted here (the keys below stay a flat table). */}
            <section className="space-y-2">
              <h2 className="text-base font-semibold">LLM Endpoints</h2>
              {endpoints === null && loading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
                  <Loader2 className="animate-spin" size={16} /> Loading endpoints…
                </div>
              ) : (endpoints ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground py-2">The gateway reported no endpoints.</p>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  {(endpoints ?? []).map((ep) => (
                    <EndpointCard key={ep.id} endpoint={ep} origin={origin} onCopy={copy} />
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h2 className="text-base font-semibold">API keys</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Keys authenticate external apps to the endpoints above. The full key is shown once, at creation.
                  </p>
                </div>
                <Button size="sm" onClick={() => setCreateOpen(true)}>
                  <Plus className="mr-1" />
                  New API key
                </Button>
              </div>

              {keys !== null && sortedKeys.length === 0 && !loading && (
                <div className="rounded-lg border border-border bg-card shadow-sm">
                  <EmptyState
                    icon={KeyRound}
                    title="No API keys yet"
                    description="Create a key to call Easy models from an external app or script through the endpoints above."
                  />
                </div>
              )}

              {keys === null && loading && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
                  <Loader2 className="animate-spin" size={16} /> Loading keys…
                </div>
              )}

              {/* Hide the table entirely when there are no rows; when rows
                  exist, the wrapper scrolls horizontally on narrow screens. */}
              <div className={`overflow-x-auto rounded-lg border border-border bg-card shadow-sm ${sortedKeys.length === 0 ? "hidden" : ""}`}>
                <table className="w-full text-sm min-w-[820px]">
                  <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Name</th>
                      <th className="px-3 py-2 font-medium">Key</th>
                      <th className="px-3 py-2 font-medium">Access</th>
                      <th className="px-3 py-2 font-medium">Created</th>
                      <th className="px-3 py-2 font-medium">Expires</th>
                      <th className="px-3 py-2 font-medium">Last used</th>
                      <th className="px-3 py-2 font-medium text-right">Uses</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 font-medium" />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedKeys.map((k) => {
                      const status = keyStatus(k);
                      return (
                        <tr key={k.id} className="border-t border-border">
                          <td className="px-3 py-2 font-medium">{k.name}</td>
                          <td className="px-3 py-2">
                            <code className="font-mono text-xs text-muted-foreground">{k.keyPrefix}…</code>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap gap-1">
                              {k.scopes.map((s) => (
                                <Badge key={s} variant="secondary" className="font-normal">{s}</Badge>
                              ))}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                            <span title={new Date(k.createdAt).toLocaleString()}>{relTime(k.createdAt)}</span>
                          </td>
                          <td className="px-3 py-2 text-xs whitespace-nowrap">
                            {k.expiresAt === null ? (
                              <span className="text-muted-foreground">Never</span>
                            ) : status === "expired" ? (
                              <span className="text-[hsl(var(--status-warn))]" title={new Date(k.expiresAt).toLocaleString()}>
                                Expired {formatDate(k.expiresAt)}
                              </span>
                            ) : (
                              <span title={new Date(k.expiresAt).toLocaleString()}>{formatDate(k.expiresAt)}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                            {k.lastUsedAt !== null ? (
                              <span title={new Date(k.lastUsedAt).toLocaleString()}>{relTime(k.lastUsedAt)}</span>
                            ) : (
                              "Never"
                            )}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{k.useCount}</td>
                          <td className="px-3 py-2">
                            <StatusPill status={status} />
                          </td>
                          <td className="px-3 py-2 text-right">
                            {status !== "revoked" && (
                              <button
                                type="button"
                                onClick={() => setRevokeTarget(k)}
                                className="text-destructive hover:text-destructive/80"
                                title="Revoke key"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>

      {/* Create key */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md" data-assist-surface="LLM Endpoints > Create API key">
          <DialogHeader>
            <DialogTitle>New API key</DialogTitle>
            <DialogDescription>
              Create a key an external app can use to call Easy models through the endpoints on this page.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">Name</span>
              <Input
                value={keyName}
                onChange={(event) => setKeyName(event.target.value)}
                autoComplete="off"
                placeholder="e.g. My CLI tool"
              />
              <span className="block text-xs text-muted-foreground">A label so you recognise the key later.</span>
            </label>

            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">Expires</span>
              <Select value={expiryPreset} onValueChange={(value) => setExpiryPreset(value as ExpiryPreset)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="never">Never</SelectItem>
                  <SelectItem value="7d">7 days</SelectItem>
                  <SelectItem value="30d">30 days</SelectItem>
                  <SelectItem value="90d">90 days</SelectItem>
                  <SelectItem value="custom">Custom…</SelectItem>
                </SelectContent>
              </Select>
            </label>

            {expiryPreset === "custom" && (
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">Expiry date and time</span>
                <Input
                  type="datetime-local"
                  value={customExpiry}
                  onChange={(event) => setCustomExpiry(event.target.value)}
                />
              </label>
            )}

            <div className="space-y-1.5 text-sm">
              <span className="font-medium">Access</span>
              <div>
                <Badge variant="secondary" className="font-normal">completions</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Keys can call the chat endpoints and list models. Nothing else.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button onClick={() => void createKey()} disabled={creating || !keyName.trim()}>
              {creating && <Loader2 className="animate-spin" />}
              Create key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Show-once: the full key, exactly once */}
      <Dialog open={createdKey !== null} onOpenChange={(open) => { if (!open) setCreatedKey(null); }}>
        <DialogContent className="sm:max-w-md" data-assist-surface="LLM Endpoints > API key created">
          <DialogHeader>
            <DialogTitle>Key created{createdKey ? `: ${createdKey.name}` : ""}</DialogTitle>
            <DialogDescription>
              Copy it now — it will never be shown again.
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-center gap-2">
            <Input
              readOnly
              value={createdKey?.token ?? ""}
              className="font-mono text-xs"
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button
              variant="outline"
              size="icon"
              className="shrink-0"
              title="Copy key"
              onClick={() => { if (createdKey) copy(createdKey.token, "Key copied"); }}
            >
              <Copy />
            </Button>
          </div>

          <DialogFooter>
            <Button onClick={() => setCreatedKey(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirm */}
      <AlertDialog open={revokeTarget !== null} onOpenChange={(open) => { if (!open && !revoking) setRevokeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {revokeTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Apps using this key will stop working immediately. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={revoking}
              onClick={(event) => {
                event.preventDefault();
                void revokeKey();
              }}
            >
              {revoking && <Loader2 className="animate-spin" />}
              Revoke key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function EndpointCard({
  endpoint: ep,
  origin,
  onCopy,
}: {
  endpoint: EndpointDescriptor;
  origin: string;
  onCopy: (text: string, label: string) => void;
}) {
  const [showQuickstart, setShowQuickstart] = useState(false);
  const completionsUrl = `${origin}${ep.completionsPath}`;
  const modelsUrl = `${origin}${ep.modelsPath}`;
  const sdkBaseUrl = sdkBaseUrlFor(ep, origin);
  const qs = buildQuickstart(ep, origin);

  return (
    <div className={`rounded-lg border border-border bg-card shadow-sm p-4 ${ep.enabled ? "" : "opacity-60"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{ep.label}</Badge>
        {!ep.enabled && (
          <span className="text-xs text-muted-foreground">Disabled in gateway config</span>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {ep.modelCount} model{ep.modelCount === 1 ? "" : "s"} available
        </span>
      </div>

      <div className="mt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Base URL — paste into your app or agent
          </span>
          <code className="shrink-0 text-[10px] text-muted-foreground">{baseUrlEnvVar(ep)}</code>
        </div>
        <div className="mt-1 flex items-center gap-1">
          <code
            className="min-w-0 flex-1 truncate rounded bg-muted/60 px-2 py-1.5 font-mono text-xs"
            title={sdkBaseUrl}
          >
            {sdkBaseUrl}
          </code>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            title="Copy base URL"
            onClick={() => onCopy(sdkBaseUrl, "Base URL copied")}
          >
            <Copy />
          </Button>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          SDKs and agents append their own paths — use this base URL, not a full path.
        </p>
      </div>

      <div className="mt-1.5 flex items-center gap-1">
        <code className="min-w-0 flex-1 truncate px-2 font-mono text-[11px] text-muted-foreground" title={completionsUrl}>
          {completionsUrl}
        </code>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title="Copy endpoint URL (raw HTTP)"
          onClick={() => onCopy(completionsUrl, "Endpoint URL copied")}
        >
          <Copy />
        </Button>
      </div>
      <div className="mt-1 flex items-center gap-1">
        <code className="min-w-0 flex-1 truncate px-2 font-mono text-[11px] text-muted-foreground" title={modelsUrl}>
          {modelsUrl}
        </code>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title="Copy models URL"
          onClick={() => onCopy(modelsUrl, "Models URL copied")}
        >
          <Copy />
        </Button>
      </div>

      <button
        type="button"
        onClick={() => setShowQuickstart((v) => !v)}
        className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className={`transition-transform ${showQuickstart ? "rotate-180" : ""}`} size={14} />
        Quickstart
      </button>

      {showQuickstart && (
        <div className="mt-2 space-y-3">
          <SnippetBlock label="curl" code={qs.curl} onCopy={onCopy} />
          <SnippetBlock label="Coding agents" code={qs.agents} onCopy={onCopy} />
          <SnippetBlock label={qs.sdkLabel} code={qs.sdk} onCopy={onCopy} />
          <p className="text-[11px] text-muted-foreground">
            Replace <code className="font-mono">&lt;model&gt;</code> with an id from the models URL above.
            {qs.note ? ` ${qs.note}` : ""}
          </p>
        </div>
      )}
    </div>
  );
}

function SnippetBlock({
  label,
  code,
  onCopy,
}: {
  label: string;
  code: string;
  onCopy: (text: string, label: string) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
        <button
          type="button"
          onClick={() => onCopy(code, `${label} snippet copied`)}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          title="Copy snippet"
        >
          <Copy size={12} /> Copy
        </button>
      </div>
      <pre className="mt-1 overflow-x-auto rounded-md bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed">{code}</pre>
    </div>
  );
}

function StatusPill({ status }: { status: KeyStatus }) {
  const cls =
    status === "active"
      ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]"
      : status === "expired"
        ? "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]"
        : "bg-muted text-muted-foreground";
  const label = status === "active" ? "Active" : status === "expired" ? "Expired" : "Revoked";
  return <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${cls}`}>{label}</span>;
}
