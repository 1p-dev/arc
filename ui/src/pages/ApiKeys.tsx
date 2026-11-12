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
import { isMcpScope, mcpScopeLabel } from "@/lib/apiKeyScopes";
import { MCP_PAGE_PATH } from "@/lib/harnessConnect";
import {
  isLiveKey,
  NEW_KEY_CHOICE,
  UNSAVED_HARNESS_KEY_WARNING,
  useHarnessKeyChoice,
  type HarnessKeyRecord,
} from "@/lib/harnessKeys";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import { useTabRoute } from "@/lib/tab-routes";
import {
  API_KEYS_BASE_PATH,
  API_KEYS_DEFAULT_TAB,
  API_KEYS_TAB_LABELS,
  API_KEYS_TABS,
  type ApiKeysTab,
} from "@/lib/apiKeysTabs";
import { HarnessConnect } from "@/components/mcp/HarnessSetup";
import { HarnessKeyPicker } from "@/components/mcp/HarnessKeyPicker";
import { SeatKeysSection, type SeatKeyRow } from "@/components/api-keys/SeatKeysSection";
import type { SeatKeyView } from "@/lib/seatKeys";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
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
import { Copy, KeyRound, Loader2, Plus, TerminalSquare, Trash2 } from "lucide-react";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";

/**
 * Admin > API keys.
 *
 * These were a section on LLM Endpoints, which read as though a key were an
 * endpoint setting. A key is a credential: it authenticates an external app,
 * it is shown once, and revoking one cuts that app off. That belongs with the
 * other credentials under Security, beside the Vault and paired Devices, not
 * under the protocol it happens to open.
 *
 * Two tabs, one per kind of key, each its own route: LLM endpoints at the bare
 * path, for apps that call models, and MCP at `/admin/api-keys/mcp`, for
 * coding harnesses. A harness key is made, or reissued, with the same picker
 * the MCP page uses (`components/mcp/HarnessKeyPicker`), so there is one
 * creator; the page lists and revokes keys, and the MCP page (`/admin/mcp`)
 * is where a harness is connected.
 */

const TAB_DESCRIPTIONS: Record<ApiKeysTab, string> = {
  llm: "Keys for apps and scripts that call Player One's models through the LLM endpoints. Each is shown in full exactly once, when you create it.",
  mcp: "Keys for coding harnesses such as Claude Code, Codex or Cursor, which connect to Player One over MCP. Each is shown in full once; a lost one can be reissued.",
};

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
  /** The contact a harness key speaks as; null on every other key. */
  contactId?: string | null;
  /** Present on a seat key an agent had made: which machine, whose seat, why it ended. */
  seat?: SeatKeyView;
};

function isSeatKey(k: ApiKeyRecord): k is ApiKeyRecord & SeatKeyRow {
  return k.seat !== undefined;
}

/**
 * What `apikeys.create` answers with. The plaintext token is TOP-LEVEL, beside
 * the redacted record; it is never nested and there is no `key` field.
 *
 * Mirrors runtime/src/gateway/server-methods/api-keys.ts
 * (`respond(true, { record, token }, undefined)`), pinned there by
 * runtime/src/gateway/server-methods/api-keys.test.ts and anchored from this
 * side by src/test/admin-api-keys-create.test.tsx. This page used to read
 * `res.key?.token`, a field the runtime has never sent, so every creation
 * reported "The runtime did not return a key" while the key itself was made
 * and stored (#666).
 */
type ApiKeyCreateResponse = {
  record: ApiKeyRecord;
  token: string;
  /** Present for a harness key: the contact it speaks as. */
  contactId?: string;
};

/**
 * The two kinds of key this page lists. A model key calls models through the
 * LLM endpoints; a harness key lets a coding harness (Claude Code, Codex,
 * Cursor) connect to Player One over MCP, as its own contact.
 */
function isHarnessKey(k: Pick<ApiKeyRecord, "scopes">): boolean {
  return k.scopes.some(isMcpScope);
}

type KeyStatus = "active" | "revoked" | "expired";

type ExpiryPreset = "never" | "7d" | "30d" | "90d" | "custom";

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(
  gw: GwClient,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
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
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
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

const API_KEYS_ASSIST_DEF = defineAssist({
  id: "admin-api-keys",
  title: "API keys: LLM endpoints",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain what a key is for, how expiry and revocation work, and what to do about a leaked one. Creating and revoking keys is an operator-only security action; no agent tool is wired for it.",
  },
  summary:
    "Admin > API keys, LLM endpoints tab: the keys external apps and scripts use to call this installation's models. " +
    "Each row shows the key's name, its safe prefix, when it was made, when it expires, when it was last used, and " +
    "what it has spent over the last 30 days in tokens and cost. The MCP tab beside it holds the keys coding " +
    "harnesses use. The full key is shown exactly once, at creation. Revoking one cuts off every app using it " +
    "immediately. The endpoints themselves are on Admin > LLM Endpoints. Below the keys, 'Seat keys made by " +
    "agents' holds the operator's switch that lets an agent working on another machine have a key made for its " +
    "seat there, and lists those keys with their machine, holder and expiry; each can be revoked, none is " +
    "shown in full, and every one stops working when its seat ends, its agent is halted, after a day, or " +
    "when the switch is turned off.",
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
      prompt:
        "Explain how API keys work here: what one lets an app do, how expiry and revocation work, and what I should do if one leaks.",
    },
  ],
});

const HARNESS_KEYS_ASSIST_DEF = defineAssist({
  id: "admin-api-keys-mcp",
  title: "API keys: MCP",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain what a harness key allows, what Owner means, what reissuing does, and what to do about a lost one. Creating, reissuing and revoking keys are operator-only security actions; no agent tool is wired for them.",
  },
  summary:
    "Admin > API keys, MCP tab: Harness access (MCP), the keys a coding harness such as Claude Code, Codex or Cursor " +
    "uses to connect to Player One. Each row says what the harness may do (Read, Chat, Decide, Notify, Memory, and Owner " +
    "when it is on), when it was made and when it was last used, with Revoke. Each harness appears in Contacts as " +
    "an agent of its own. New harness key opens the same key picker as the MCP page: create a key, or choose an " +
    "existing one and paste the key the operator saved or reissue it. Once the dialog holds a key it shows it " +
    "masked with Show and Copy, and how to connect a harness with it filled in. How to connect a harness, and what " +
    "it can do, is on Admin > Communications > MCP.",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "API keys",
    placeholder: "Ask about harness keys…",
  },
  prompts: [
    {
      id: "explain-harness-keys",
      label: "Explain harness keys",
      prompt:
        "Explain harness keys here: what each permission lets a coding harness do, what Owner means, and what I should do if a laptop with one is lost.",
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
    "This dialog creates an access key for an external app calling models through the LLM endpoints. Give it a " +
    "recognisable name and the shortest useful expiry. The full key is shown once after creation.",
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
    "this dialog; Player One keeps only the safe prefix and cannot show the full key again.",
  skills: ["ui-endpoints"],
});

const HARNESS_KEY_DIALOG_ASSIST_DEF = defineAssist({
  id: "api-keys-harness-key",
  title: "Harness key",
  coverage: {
    level: "info",
    notes: "Creating, pasting and reissuing a harness key are operator-only actions in this dialog; the assistant never sees a key.",
  },
  summary:
    "This dialog holds the same key picker as the MCP page. It creates a harness key (a name, what it may do as " +
    "toggles with Read, Chat, Decide, Notify and Memory on and Owner off, and an expiry), or takes an existing one: " +
    "paste the key the operator saved, or reissue it, which gives the same key a new secret and stops the old one at " +
    "once. The held key is shown masked with Show and Copy, and the harness steps below it (Claude Code, Codex, " +
    "Cursor, VS Code, Other; Let the agent do it or Do it myself) carry it. Closing the dialog forgets the key.",
  skills: ["ui-endpoints", "ui-mcp"],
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
  // Each tab is a route: LLM endpoints at the bare path, MCP at /admin/api-keys/mcp.
  const { tab, setTab } = useTabRoute<ApiKeysTab>({
    basePath: API_KEYS_BASE_PATH,
    tabs: API_KEYS_TABS,
    defaultTab: API_KEYS_DEFAULT_TAB,
  });
  useAssistDefinition(tab === "mcp" ? HARNESS_KEYS_ASSIST_DEF : API_KEYS_ASSIST_DEF, "page");
  const gw = useGateway();
  // The origin the runtime answers on, as the MCP page and LLM Endpoints build their URLs.
  const origin = gw.httpBaseUrl || window.location.origin;

  // What each key has actually spent. Kept beside the key it belongs to,
  // because "this key is live" and "this key is costing money" are the two
  // things an operator wants at the same moment.
  const { data: usage, refetch: refetchUsage } = useApiKeyUsage({ days: SPEND_WINDOW_DAYS });
  const spendByKey = useMemo(
    () => new Map((usage?.keys ?? []).map((entry) => [entry.id, entry.totals])),
    [usage],
  );

  const [keys, setKeys] = useState<ApiKeyRecord[] | null>(null);
  // The operator's switch that lets agents make seat keys, as apikeys.list reports it.
  const [seatKeysEnabled, setSeatKeysEnabled] = useState(false);
  const [togglingSeatKeys, setTogglingSeatKeys] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // The model-key dialog. A harness key has its own, which holds the shared picker.
  const [createOpen, setCreateOpen] = useState(false);
  const [harnessOpen, setHarnessOpen] = useState(false);
  // The harness dialog holds a key just made or reissued until it is copied:
  // closing it, or leaving the page, would lose that key for good.
  const [harnessKeyUnsaved, setHarnessKeyUnsaved] = useState(false);
  useUnsavedChangesWarning(harnessOpen && harnessKeyUnsaved, UNSAVED_HARNESS_KEY_WARNING);
  const closeHarnessDialog = () => {
    if (harnessKeyUnsaved && !window.confirm(UNSAVED_HARNESS_KEY_WARNING)) return;
    setHarnessKeyUnsaved(false);
    setHarnessOpen(false);
  };
  const [keyName, setKeyName] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customExpiry, setCustomExpiry] = useState("");
  const [creating, setCreating] = useState(false);
  // The plaintext key is returned exactly once by the runtime. It lives in
  // state only while the show-once dialog is open and is cleared on close.
  const [createdKey, setCreatedKey] = useState<{ name: string; token: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  useAssistDefinition(createOpen ? KEY_CREATE_ASSIST_DEF : null, "modal");
  useAssistDefinition(harnessOpen ? HARNESS_KEY_DIALOG_ASSIST_DEF : null, "modal");
  useAssistDefinition(createdKey ? KEY_CREATED_ASSIST_DEF : null, "modal");
  useAssistDefinition(revokeTarget ? KEY_REVOKE_ASSIST_DEF : null, "modal");

  // Active keys first, then expired, then revoked; newest first within each.
  const sortedKeys = useMemo(() => {
    const order: Record<KeyStatus, number> = { active: 0, expired: 1, revoked: 2 };
    return [...(keys ?? [])].sort(
      (a, b) => order[keyStatus(a)] - order[keyStatus(b)] || b.createdAt - a.createdAt,
    );
  }, [keys]);
  // Each key in its own section: a harness key opens no model endpoint and a
  // model key opens no harness surface, so neither list shows the other's.
  // A seat key opens the model endpoints too, but an agent made it, so it is
  // listed with its seat in its own section, not among the operator's keys.
  const modelKeys = useMemo(() => sortedKeys.filter((k) => !isHarnessKey(k) && !isSeatKey(k)), [sortedKeys]);
  const seatKeys = useMemo(() => sortedKeys.filter(isSeatKey), [sortedKeys]);
  const harnessKeys = useMemo(() => sortedKeys.filter(isHarnessKey), [sortedKeys]);
  const liveHarnessKeys = useMemo(() => harnessKeys.filter((k) => isLiveKey(k)), [harnessKeys]);

  const refresh = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const ks = await gwCall<{ keys: ApiKeyRecord[]; seatKeys?: { enabled?: boolean } }>(gw, "apikeys.list");
        setKeys(Array.isArray(ks.keys) ? ks.keys : []);
        setSeatKeysEnabled(ks.seatKeys?.enabled === true);
        setError(null);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [gw],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live refresh: the runtime broadcasts apikeys.changed after create/revoke
  // (covers changes made from other sessions too).
  useEffect(() => {
    return gw.on("apikeys.changed", () => {
      void refresh(true);
      refetchUsage();
    });
  }, [gw, refresh, refetchUsage]);

  const copy = useCallback((text: string, label: string) => {
    navigator.clipboard
      .writeText(text)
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

  const openCreate = useCallback(() => {
    setKeyName("");
    setExpiryPreset("never");
    setCustomExpiry("");
    setCreateOpen(true);
  }, []);

  const createKey = useCallback(async () => {
    const name = keyName.trim();
    if (!name) {
      toast.error("Give the key a name.");
      return;
    }
    setCreating(true);
    try {
      const expiresAt = computeExpiresAt();
      const res = await gwCall<ApiKeyCreateResponse>(gw, "apikeys.create", {
        name,
        ...(expiresAt === null ? {} : { expiresAt }),
      });
      const token = res.token;
      if (!token) throw new Error("The runtime did not return a key.");
      setCreateOpen(false);
      setKeyName("");
      setExpiryPreset("never");
      setCustomExpiry("");
      // The stored record names the key from here on, so the show-once dialog
      // says what the list will say. The typed name is the fallback for a
      // runtime that answered with a token and nothing else.
      setCreatedKey({ name: res.record?.name ?? name, token });
      void refresh(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCreating(false);
    }
  }, [gw, keyName, computeExpiresAt, refresh]);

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

  const toggleSeatKeys = useCallback(
    async (enabled: boolean) => {
      setTogglingSeatKeys(true);
      try {
        const res = await gwCall<{ enabled: boolean; ended?: number }>(gw, "apikeys.setSeatKeys", { enabled });
        setSeatKeysEnabled(res.enabled === true);
        const ended = res.ended ?? 0;
        toast.success(
          enabled
            ? "Agents can now make seat keys."
            : ended > 0
              ? `Agents can no longer make seat keys. ${ended} seat key${ended === 1 ? "" : "s"} stopped working.`
              : "Agents can no longer make seat keys.",
        );
        void refresh(true);
      } catch (e) {
        toast.error((e as Error).message);
      } finally {
        setTogglingSeatKeys(false);
      }
    },
    [gw, refresh],
  );

  const stickyHeader = (
    <ResponsiveTabHeader role="navigation" aria-label="API keys sections">
      {API_KEYS_TABS.map((value) => (
        <ResponsiveTab key={value} active={tab === value} onClick={() => setTab(value)}>
          {API_KEYS_TAB_LABELS[value]}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={KeyRound}
          title="API keys"
          titleAction={
            tab === "mcp" ? (
              <AssistExplainButton
                prompt="Explain harness keys here: what each tick lets a coding harness do, what Owner means, and what I should do if a laptop with one is lost."
                title="Help with harness keys"
              />
            ) : (
              <AssistExplainButton
                prompt="Explain API keys here: what one lets an external app do, how expiry and revocation work, and what I should do if one leaks."
                title="Help with API keys"
              />
            )
          }
          description={TAB_DESCRIPTIONS[tab]}
        />
      )}
    >
      <div className="space-y-6" data-assist-surface={`Admin › API keys › ${API_KEYS_TAB_LABELS[tab]}`}>
        {error ? (
          <Notice tone="danger" accent>
            <NoticeTitle>Couldn't load API keys</NoticeTitle>
            <NoticeText>{error}</NoticeText>
            <NoticeEnd>
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}

        {tab === "llm" ? (
          <>
            <section className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <h2 className="text-base font-semibold">LLM endpoint keys</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Each key authenticates one external app. The full key is shown once, when you create
                    it.
                  </p>
                </div>
                <Button size="sm" onClick={openCreate}>
                  <Plus className="mr-1" />
                  New API key
                </Button>
              </div>

              {keys !== null && modelKeys.length === 0 && !loading && (
                <div className="rounded-lg bg-card shadow-surface">
                  <EmptyState
                    icon={KeyRound}
                    title="No API keys yet"
                    description="Create a key to call Player One models from an external app or script."
                  />
                </div>
              )}

              {keys === null && loading && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
                  <Loader2 className="animate-spin" size={16} /> Loading keys…
                </div>
              )}

              {/* Flat rows with thin separators, two lines each: what the key is,
                  then how it is scoped and what it has done. The ten-column table
                  this replaced needed 980px and scrolled sideways on a laptop. */}
              <div
                className={`divide-y divide-border border-y border-border ${
                  modelKeys.length === 0 ? "hidden" : ""
                }`}
              >
                {modelKeys.map((k) => {
                  const status = keyStatus(k);
                  const spend = spendByKey.get(k.id);
                  const canSpend = k.scopes.includes(MODEL_SCOPE);
                  return (
                    <div
                      key={k.id}
                      data-key-id={k.id}
                      className={`flex items-start gap-4 py-2.5 ${
                        status === "revoked" ? "opacity-60" : ""
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">{k.name}</span>
                          {status !== "active" && <StatusPill status={status} />}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          <code className="font-mono">{k.keyPrefix}…</code>
                          {" · "}
                          {k.scopes.join(", ")}
                          {" · "}
                          <span title={new Date(k.createdAt).toLocaleString()}>
                            created {relTime(k.createdAt)}
                          </span>
                          {k.expiresAt !== null && (
                            <span title={new Date(k.expiresAt).toLocaleString()}>
                              {" · "}
                              {status === "expired" ? "expired" : "expires"} {formatDate(k.expiresAt)}
                            </span>
                          )}
                          {" · "}
                          <span title={REQUESTS_HINT}>
                            {k.useCount} request{k.useCount === 1 ? "" : "s"}
                          </span>
                          {k.lastUsedAt !== null && (
                            <span title={new Date(k.lastUsedAt).toLocaleString()}>
                              {" · "}last used {relTime(k.lastUsedAt)}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0 text-right">
                        {spend && spend.calls > 0 ? (
                          <>
                            <div className="text-sm font-medium tabular-nums text-foreground">
                              {formatCost(spend.costUsd)}
                            </div>
                            <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                              {formatTokens(spend.totalTokens)} tokens · {spend.calls} call
                              {spend.calls === 1 ? "" : "s"}
                            </div>
                          </>
                        ) : canSpend ? (
                          // Could spend, has not yet.
                          <>
                            <div className="text-sm text-muted-foreground">—</div>
                            <div className="mt-0.5 text-xs text-muted-foreground">
                              nothing in {SPEND_WINDOW_DAYS} days
                            </div>
                          </>
                        ) : (
                          // Cannot spend at all: a history reader can rack up hundreds
                          // of thousands of requests and still cost nothing, which
                          // reads as a bug without this.
                          <div className="text-xs text-muted-foreground" title={NO_MODEL_ACCESS_HINT}>
                            No model access
                          </div>
                        )}
                      </div>

                      <div className="w-6 shrink-0 pt-0.5 text-right">
                        {status !== "revoked" && (
                          <button
                            type="button"
                            onClick={() => setRevokeTarget(k)}
                            className="text-muted-foreground hover:text-destructive"
                            title={`Revoke ${k.name}`}
                            aria-label={`Revoke ${k.name}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <SeatKeysSection
              enabled={seatKeysEnabled}
              toggling={togglingSeatKeys}
              onToggle={(enabled) => void toggleSeatKeys(enabled)}
              keys={seatKeys}
              onRevoke={(row) => setRevokeTarget(seatKeys.find((k) => k.id === row.id) ?? null)}
              formatWhen={relTime}
            />

            <p className="text-xs text-muted-foreground">
              The endpoints these keys open are on{" "}
              <Link
                to="/admin/endpoints"
                className="underline underline-offset-2 hover:text-foreground"
              >
                LLM Endpoints
              </Link>
              . The spend figures here are {SPEND_WINDOW_DAYS}-day totals; to see the individual calls
              behind them, open{" "}
              <Link
                to="/admin/usage/calls"
                className="underline underline-offset-2 hover:text-foreground"
              >
                Usage › API calls
              </Link>
              .
            </p>
          </>
        ) : (
          <section className="space-y-2" data-assist-surface="Admin › API keys › Harness access">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold">Harness access (MCP)</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Let a coding harness such as Claude Code, Codex or Cursor read your chats, talk to
                  agents and pick up work Player One leaves for it. Each key appears in Contacts as an agent of
                  its own, so what the harness says is never shown as yours. Connect one on the{" "}
                  <Link
                    to={MCP_PAGE_PATH}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    MCP page
                  </Link>
                  .
                </p>
              </div>
              <Button size="sm" onClick={() => setHarnessOpen(true)}>
                <Plus className="mr-1" />
                New harness key
              </Button>
            </div>

            {keys !== null && harnessKeys.length === 0 && !loading && (
              <div className="rounded-lg bg-card shadow-surface">
                <EmptyState
                  icon={TerminalSquare}
                  title="No harness keys yet"
                  description="Create one to connect Claude Code, Codex, Cursor or VS Code to Player One."
                />
              </div>
            )}

            <div
              className={`divide-y divide-border border-y border-border ${
                harnessKeys.length === 0 ? "hidden" : ""
              }`}
            >
              {harnessKeys.map((k) => {
                const status = keyStatus(k);
                return (
                  <div
                    key={k.id}
                    data-harness-key-id={k.id}
                    className={`flex items-start gap-4 py-2.5 ${status === "revoked" ? "opacity-60" : ""}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{k.name}</span>
                        {status !== "active" && <StatusPill status={status} />}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        <code className="font-mono">{k.keyPrefix}…</code>
                        {" · "}
                        {k.scopes.map(mcpScopeLabel).join(", ")}
                        {" · "}
                        <span title={new Date(k.createdAt).toLocaleString()}>
                          created {relTime(k.createdAt)}
                        </span>
                        {k.expiresAt !== null && (
                          <span title={new Date(k.expiresAt).toLocaleString()}>
                            {" · "}
                            {status === "expired" ? "expired" : "expires"} {formatDate(k.expiresAt)}
                          </span>
                        )}
                        {" · "}
                        {k.lastUsedAt !== null ? (
                          <span title={new Date(k.lastUsedAt).toLocaleString()}>
                            last used {relTime(k.lastUsedAt)}
                          </span>
                        ) : (
                          "never used"
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 pt-0.5">
                      {status !== "revoked" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                          onClick={() => setRevokeTarget(k)}
                          aria-label={`Revoke ${k.name}`}
                        >
                          Revoke
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Create key */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Create">
          <DialogHeader>
            <DialogTitle>New API key</DialogTitle>
            <DialogDescription>
              Create a key an external app can use to call Player One models through the LLM endpoints.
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
              <span className="block text-xs text-muted-foreground">
                A label so you recognise the key later.
              </span>
            </label>

            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">Expires</span>
              <Select
                value={expiryPreset}
                onValueChange={(value) => setExpiryPreset(value as ExpiryPreset)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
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
                <Badge variant="secondary" className="font-normal">
                  completions
                </Badge>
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
      <Dialog
        open={createdKey !== null}
        onOpenChange={(open) => {
          if (!open) setCreatedKey(null);
        }}
      >
        <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Key created">
          <DialogHeader>
            <DialogTitle>Key created{createdKey ? `: ${createdKey.name}` : ""}</DialogTitle>
            <DialogDescription>Copy it now — it will never be shown again.</DialogDescription>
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
              onClick={() => {
                if (createdKey) copy(createdKey.token, "Key copied");
              }}
            >
              <Copy />
            </Button>
          </div>

          <DialogFooter>
            <Button onClick={() => setCreatedKey(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Harness key: the MCP page's picker, then how to connect with the key it holds */}
      <Dialog open={harnessOpen} onOpenChange={(open) => (open ? setHarnessOpen(true) : closeHarnessDialog())}>
        <DialogContent
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-assist-surface="Admin › API keys › Harness key"
        >
          <DialogHeader>
            <DialogTitle>Harness key</DialogTitle>
            <DialogDescription>
              Create a key for a coding harness, or take one you have. Then connect the harness with it.
            </DialogDescription>
          </DialogHeader>
          <HarnessKeyDialogBody
            keys={liveHarnessKeys}
            origin={origin}
            onKeysChanged={() => void refresh(true)}
            onLeave={() => setHarnessOpen(false)}
            onUnsavedKeyChange={setHarnessKeyUnsaved}
          />
          <DialogFooter>
            <Button onClick={closeHarnessDialog}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirm */}
      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revoking) setRevokeTarget(null);
        }}
      >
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

/**
 * Mounted with the dialog, so every opening starts on a new key and closing
 * it forgets any key it held.
 */
function HarnessKeyDialogBody({
  keys,
  origin,
  onKeysChanged,
  onLeave,
  onUnsavedKeyChange,
}: {
  keys: HarnessKeyRecord[];
  origin: string;
  onKeysChanged: () => void;
  /** Following the link leaves the page, and the key with it. */
  onLeave: () => void;
  /** Whether a key just made or reissued is held and not yet copied. */
  onUnsavedKeyChange: (unsaved: boolean) => void;
}) {
  const choice = useHarnessKeyChoice(NEW_KEY_CHOICE);
  const { unsavedKey } = choice;
  useEffect(() => {
    onUnsavedKeyChange(unsavedKey);
  }, [unsavedKey, onUnsavedKeyChange]);
  return (
    <div className="space-y-5">
      <HarnessKeyPicker keys={keys} choice={choice} onKeysChanged={onKeysChanged} />
      {choice.held ? (
        <section className="space-y-2" aria-labelledby="harness-key-connect" data-assist-surface="Admin › API keys › Harness key › Connect">
          <h3 id="harness-key-connect" className="text-sm font-semibold">
            Connect a harness
          </h3>
          <HarnessConnect
            origin={origin}
            held={choice.held}
            revealed={choice.revealed}
            onKeyCopied={choice.markHeldCopied}
          />
          <p className="text-xs text-muted-foreground">
            The same steps, and what a harness can do, are on the{" "}
            <Link to={MCP_PAGE_PATH} onClick={onLeave} className="underline underline-offset-2 hover:text-foreground">
              MCP page
            </Link>
            .
          </p>
        </section>
      ) : null}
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
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${cls}`}>
      {label}
    </span>
  );
}
