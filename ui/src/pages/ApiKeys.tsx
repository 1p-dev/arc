import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { useApiKeyUsage } from "@/gateway/jobsApi";
import { formatCost, formatTokens } from "@/lib/format-usage";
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
import { Copy, Eye, EyeOff, KeyRound, Loader2, Plus, ScrollText, Trash2 } from "lucide-react";

/**
 * Admin > API keys.
 *
 * These were a section on LLM Endpoints, which read as though a key were an
 * endpoint setting. A key is a credential: it authenticates an external app,
 * it is shown once, and revoking one cuts that app off. That belongs with the
 * other credentials under Security, beside the Vault and paired Devices, not
 * under the protocol it happens to open.
 */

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
  /** Whether the call log may keep a short excerpt of this key's prompts. */
  storePreview?: boolean;
};

type KeyStatus = "active" | "revoked" | "expired";

type ExpiryPreset = "never" | "7d" | "30d" | "90d" | "custom";

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const msg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  throw new Error(msg);
}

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

/** Trailing window for the spend column. Long enough to be useful at a glance,
 *  short enough that the figure still describes what the key is doing now. */
const SPEND_WINDOW_DAYS = 30;

/**
 * Requests and billed calls deliberately disagree, and the gap confuses people
 * who assume one is wrong. A request is counted whenever the key authenticates,
 * which includes asking for the model list and calls the provider then refused;
 * a billed call is one that actually reached a model and cost something.
 */
const REQUESTS_HINT =
  "Every time this key was accepted, including model listings, calls that failed, and keys that " +
  "read history rather than calling models at all. Calls that actually cost money are counted under Spend.";

/** Only a key that can call models can spend anything. */
const MODEL_SCOPE = "completions";

const NO_MODEL_ACCESS_HINT =
  "This key cannot call models, so it never costs anything. Its requests are reads of other kinds.";

/**
 * The call log keeps a short excerpt of each prompt so a row can be recognised
 * rather than read as a line of numbers. It is on by default because this is
 * the operator's own instance reading its own traffic, and off for keys that
 * carry someone else's data. Turning it off never affects the accounting.
 */
const PREVIEW_ON_HINT =
  "The call log keeps a short excerpt of what this key sends. Click to stop storing excerpts; counts and costs are unaffected.";

const PREVIEW_OFF_HINT =
  "The call log stores no excerpt of what this key sends. Click to start storing one; counts and costs are unaffected.";

const API_KEYS_ASSIST_DEF = defineAssist({
  id: "admin-api-keys",
  title: "API keys",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain what a key is for, how expiry and revocation work, and what to do about a leaked one. Creating and revoking keys is an operator-only security action; no agent tool is wired for it.",
  },
  summary:
    "Admin > API keys: the credentials external apps use to reach this instance's LLM endpoints. Each row shows " +
    "the key's name, its safe prefix, when it was made, when it expires, when it was last used, and what it has " +
    "spent over the last 30 days in tokens and cost. The full key is shown exactly once, at creation. Revoking " +
    "one cuts off every app using it immediately. The endpoints themselves are on Admin > LLM Endpoints.",
  context:
    "Requests and Spend deliberately count different things, and operators do ask why they disagree. Requests " +
    "counts every time the key was accepted, including listing the available models and calls a provider then " +
    "refused; Spend counts only calls that reached a model and cost money. A key can therefore show many " +
    "requests and no spend, which usually means an app is connecting but its calls are failing. The per-model " +
    "and per-day breakdown of the same spend is on Admin > Usage.",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "API keys",
    placeholder: "Ask about API keys…",
  },
  prompts: [
    {
      id: "explain-api-keys",
      label: "Explain API keys",
      prompt: "Explain how API keys work here: what one lets an app do, how expiry and revocation work, and what I should do if one leaks.",
    },
  ],
});

const KEY_CREATE_ASSIST_DEF = defineAssist({
  id: "api-keys-create",
  title: "Create API key",
  coverage: {
    level: "info",
    notes: "Creating the key is an operator-only security action in this dialog.",
  },
  summary:
    "This dialog creates an access key for an external app. Give it a recognisable name and the shortest useful " +
    "expiry. The full key is shown once after creation.",
  skills: ["ui-endpoints"],
});

const KEY_CREATED_ASSIST_DEF = defineAssist({
  id: "api-keys-created",
  title: "API key created",
  coverage: {
    level: "info",
    notes: "Only the operator can copy and store the one-time key shown in this dialog.",
  },
  summary:
    "The new key is visible exactly once. Copy it into the external app's secure credential store before closing " +
    "this dialog; Easy keeps only the safe prefix and cannot show the full key again.",
  skills: ["ui-endpoints"],
});

const KEY_REVOKE_ASSIST_DEF = defineAssist({
  id: "api-keys-revoke",
  title: "Revoke API key",
  coverage: {
    level: "info",
    notes: "Revocation is an operator-only security action in this confirmation dialog.",
  },
  summary:
    "Revoking this key immediately stops every external app using it. The action cannot be undone; create a " +
    "replacement key if access is needed again.",
  skills: ["ui-endpoints"],
});

export default function ApiKeys() {
  useAssistDefinition(API_KEYS_ASSIST_DEF, "page");
  const gw = useGateway();

  // What each key has actually spent. Kept beside the key it belongs to,
  // because "this key is live" and "this key is costing money" are the two
  // things an operator wants at the same moment.
  const { data: usage, refetch: refetchUsage } = useApiKeyUsage({ days: SPEND_WINDOW_DAYS });
  const spendByKey = useMemo(
    () => new Map((usage?.keys ?? []).map((entry) => [entry.id, entry.totals])),
    [usage],
  );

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
  useAssistDefinition(createOpen ? KEY_CREATE_ASSIST_DEF : null, "modal");
  useAssistDefinition(createdKey ? KEY_CREATED_ASSIST_DEF : null, "modal");
  useAssistDefinition(revokeTarget ? KEY_REVOKE_ASSIST_DEF : null, "modal");

  // Active keys first, then expired, then revoked; newest first within each.
  const sortedKeys = useMemo(() => {
    const order: Record<KeyStatus, number> = { active: 0, expired: 1, revoked: 2 };
    return [...(keys ?? [])].sort(
      (a, b) => order[keyStatus(a)] - order[keyStatus(b)] || b.createdAt - a.createdAt,
    );
  }, [keys]);

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const ks = await gwCall<{ keys: ApiKeyRecord[] }>(gw, "apikeys.list");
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
    return gw.on("apikeys.changed", () => {
      void refresh(true);
      refetchUsage();
    });
  }, [gw, refresh, refetchUsage]);

  const copy = useCallback((text: string, label: string) => {
    navigator.clipboard.writeText(text)
      .then(() => toast.success(label))
      .catch(() => {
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
    const days = expiryPreset === "7d" ? 7 : expiryPreset === "30d" ? 30 : 90;
    return Date.now() + days * 24 * 60 * 60 * 1000;
  }, [expiryPreset, customExpiry]);

  const createKey = useCallback(async () => {
    const name = keyName.trim();
    if (!name) {
      toast.error("Give the key a name.");
      return;
    }
    setCreating(true);
    try {
      const expiresAt = computeExpiresAt();
      const res = await gwCall<{ key?: { token?: string } }>(gw, "apikeys.create", {
        name,
        ...(expiresAt === null ? {} : { expiresAt }),
      });
      const token = res.key?.token;
      if (!token) throw new Error("The gateway did not return a key.");
      setCreateOpen(false);
      setKeyName("");
      setExpiryPreset("never");
      setCustomExpiry("");
      setCreatedKey({ name, token });
      void refresh(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCreating(false);
    }
  }, [gw, keyName, computeExpiresAt, refresh]);

  // Whether the call log keeps a readable excerpt of what this key sent. The
  // counts, the cost and the prompt hash are recorded either way, so turning
  // this off loses recognisability, not accounting.
  const togglePreview = useCallback(async (key: ApiKeyRecord) => {
    const next = key.storePreview === false;
    try {
      await gwCall(gw, "apikeys.setPreview", { id: key.id, storePreview: next });
      toast.success(
        next
          ? `Prompt excerpts on for ${key.name}.`
          : `Prompt excerpts off for ${key.name}.`,
      );
      void refresh(true);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [gw, refresh]);

  const revokeKey = useCallback(async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      await gwCall(gw, "apikeys.revoke", { id: revokeTarget.id });
      toast.success(`Revoked ${revokeTarget.name}.`);
      setRevokeTarget(null);
      void refresh(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setRevoking(false);
    }
  }, [gw, revokeTarget, refresh]);

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Admin › API keys">
        <PageHeader
          icon={KeyRound}
          title="API keys"
          titleAction={(
            <AssistExplainButton
              prompt="Explain API keys here: what one lets an external app do, how expiry and revocation work, and what I should do if one leaks."
              title="Ask Easy Support about API keys"
            />
          )}
          description="The credentials external apps use to reach this instance. Each is shown in full exactly once, when you create it."
        />

        {error ? (
          <div className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-foreground">Couldn't load API keys</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{error}</div>
            </div>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()}>
              Try again
            </Button>
          </div>
        ) : null}

        <section className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold">API keys</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Each key authenticates one external app. The full key is shown once, when you create it.
              </p>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link to="/admin/api-keys/calls">
                <ScrollText size={14} className="mr-1" />
                Call log
              </Link>
            </Button>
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
                description="Create a key to call Easy models from an external app or script."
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
            <table className="w-full text-sm min-w-[980px]">
              <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">Key</th>
                  <th className="px-3 py-2 font-medium">Access</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                  <th className="px-3 py-2 font-medium">Expires</th>
                  <th className="px-3 py-2 font-medium">Last used</th>
                  <th className="px-3 py-2 font-medium text-right" title={REQUESTS_HINT}>
                    Requests
                  </th>
                  <th className="px-3 py-2 font-medium text-right whitespace-nowrap">
                    Spend ({SPEND_WINDOW_DAYS} days)
                  </th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {sortedKeys.map((k) => {
                  const status = keyStatus(k);
                  const spend = spendByKey.get(k.id);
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
                      <td className="px-3 py-2 text-right tabular-nums" title={REQUESTS_HINT}>
                        {k.useCount}
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {spend && spend.calls > 0 ? (
                          <>
                            <div className="tabular-nums font-medium">{formatCost(spend.costUsd)}</div>
                            <div className="text-[11px] text-muted-foreground tabular-nums">
                              {formatTokens(spend.totalTokens)} tokens · {spend.calls} call
                              {spend.calls === 1 ? "" : "s"}
                            </div>
                          </>
                        ) : k.scopes.includes(MODEL_SCOPE) ? (
                          // Could spend, has not yet.
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          // Cannot spend at all: a history reader can rack up
                          // hundreds of thousands of requests and still cost
                          // nothing, which reads as a bug without this.
                          <span className="text-[11px] text-muted-foreground" title={NO_MODEL_ACCESS_HINT}>
                            No model access
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <StatusPill status={status} />
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-2">
                          <Link
                            to={`/admin/api-keys/calls?key=${encodeURIComponent(k.id)}`}
                            className="text-muted-foreground hover:text-foreground"
                            title={`See the individual calls ${k.name} made`}
                          >
                            <ScrollText size={14} />
                          </Link>
                          {k.scopes.includes(MODEL_SCOPE) && (
                            <button
                              type="button"
                              onClick={() => void togglePreview(k)}
                              className="text-muted-foreground hover:text-foreground"
                              title={
                                k.storePreview === false
                                  ? PREVIEW_OFF_HINT
                                  : PREVIEW_ON_HINT
                              }
                              aria-label={
                                k.storePreview === false
                                  ? `Turn on prompt excerpts for ${k.name}`
                                  : `Turn off prompt excerpts for ${k.name}`
                              }
                            >
                              {k.storePreview === false ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          )}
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
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <p className="text-xs text-muted-foreground">
          The endpoints these keys open are on{" "}
          <Link to="/admin/endpoints" className="underline underline-offset-2 hover:text-foreground">
            LLM Endpoints
          </Link>
          .
        </p>
      </div>

      {/* Create key */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Create">
          <DialogHeader>
            <DialogTitle>New API key</DialogTitle>
            <DialogDescription>
              Create a key an external app can use to call Easy models through the LLM endpoints.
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
        <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Key created">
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
        <AlertDialogContent data-assist-surface="Admin › API keys › Revoke">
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
