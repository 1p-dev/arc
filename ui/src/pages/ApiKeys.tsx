import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, KeyRound, Plus, TerminalSquare } from "lucide-react";
import { toast } from "sonner";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useGateway } from "@/gateway/hooks";
import { useApiKeyUsage } from "@/gateway/jobsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import { MCP_PAGE_PATH } from "@/lib/harnessConnect";
import { isLiveKey, UNSAVED_HARNESS_KEY_WARNING } from "@/lib/harnessKeys";
import { useTabRoute } from "@/lib/tab-routes";
import {
  API_KEYS_BASE_PATH,
  API_KEYS_DEFAULT_TAB,
  API_KEYS_TAB_LABELS,
  API_KEYS_TABS,
  type ApiKeysTab,
} from "@/lib/apiKeysTabs";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import {
  API_KEYS_ASSIST_DEF,
  HARNESS_KEY_DIALOG_ASSIST_DEF,
  HARNESS_KEYS_ASSIST_DEF,
  KEY_CREATE_ASSIST_DEF,
  KEY_CREATED_ASSIST_DEF,
  KEY_REVOKE_ASSIST_DEF,
  KEY_SETTINGS_ASSIST_DEF,
} from "./api-keys/api-keys-assist";
import { CreatedKeyDialog, CreateKeyDialog, HarnessKeyDialog, KeySettingsDialog, RevokeKeyDialog } from "./api-keys/ApiKeysDialogs";
import {
  isHarnessKey,
  isPlainCompletionsKey,
  keyMatches,
  keysCount,
  keyStatus,
  sortKeys,
  type ApiKeyRecord,
} from "./api-keys/key-format";
import { COMPLETIONS_OWNER_SCOPE } from "@/lib/apiKeyScopes";
import { KeyListBody, type KeysReadState } from "./api-keys/KeyListBody";
import { HarnessKeyRow, ModelKeyRow, SPEND_WINDOW_DAYS } from "./api-keys/KeyRows";
import { SeatKeysSection, type SeatKeyRow } from "./api-keys/SeatKeysSection";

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
 * path, for apps that call models (with the seat keys agents made under
 * them), and MCP at `/admin/api-keys/mcp`, for coding harnesses. A harness key
 * is made, or reissued, with the same picker the MCP page uses
 * (`components/mcp/HarnessKeyPicker`), so there is one creator; the page lists
 * and revokes keys, and the MCP page (`/admin/mcp`) is where a harness is
 * connected. The page holds the data and the calls; its sections, rows and
 * dialogs are in `api-keys/`. The header's filter narrows every list.
 */

/** The page's one line. */
const API_KEYS_PAGE_DESCRIPTION =
  "The keys other apps use to reach this instance: model keys for the LLM endpoints, and harness keys for coding tools over MCP.";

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

function isSeatKey(k: ApiKeyRecord): k is ApiKeyRecord & SeatKeyRow {
  return k.seat !== undefined;
}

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
  const { query: search } = useHeaderSearch();
  const query = search.trim();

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
  // The plaintext key is returned exactly once by the runtime. It lives in
  // state only while the show-once dialog is open and is cleared on close.
  const [createdKey, setCreatedKey] = useState<{ name: string; token: string } | null>(null);
  const [settingsTargetId, setSettingsTargetId] = useState<string | null>(null);
  const [savingOwner, setSavingOwner] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  const sortedKeys = useMemo(() => sortKeys(keys ?? []), [keys]);
  // Each key in its own section: a harness key opens no model endpoint and a
  // model key opens no harness surface, so neither list shows the other's.
  // A machine seat key an older build made opened the model endpoints too, so
  // the ended ones still listed show with their seat in a section of their own.
  const modelKeys = useMemo(() => sortedKeys.filter((k) => !isHarnessKey(k) && !isSeatKey(k)), [sortedKeys]);
  const settingsTarget = useMemo(
    () =>
      settingsTargetId
        ? modelKeys.find((k) => k.id === settingsTargetId && keyStatus(k) === "active" && isPlainCompletionsKey(k)) ?? null
        : null,
    [modelKeys, settingsTargetId],
  );
  useAssistDefinition(createOpen ? KEY_CREATE_ASSIST_DEF : null, "modal");
  useAssistDefinition(harnessOpen ? HARNESS_KEY_DIALOG_ASSIST_DEF : null, "modal");
  useAssistDefinition(createdKey ? KEY_CREATED_ASSIST_DEF : null, "modal");
  useAssistDefinition(settingsTarget ? KEY_SETTINGS_ASSIST_DEF : null, "modal");
  useAssistDefinition(revokeTarget ? KEY_REVOKE_ASSIST_DEF : null, "modal");
  const seatKeys = useMemo(() => sortedKeys.filter(isSeatKey), [sortedKeys]);
  const harnessKeys = useMemo(() => sortedKeys.filter(isHarnessKey), [sortedKeys]);
  const liveHarnessKeys = useMemo(() => harnessKeys.filter((k) => isLiveKey(k)), [harnessKeys]);
  const shownModelKeys = useMemo(() => modelKeys.filter((k) => keyMatches(k, query)), [modelKeys, query]);
  const shownSeatKeys = useMemo(() => seatKeys.filter((k) => keyMatches(k, query)), [seatKeys, query]);
  const shownHarnessKeys = useMemo(() => harnessKeys.filter((k) => keyMatches(k, query)), [harnessKeys, query]);

  const refresh = useCallback(
    async (silent = false) => {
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

  const createKey = useCallback(
    async (name: string, expiresAt: number | null, owner: boolean) => {
      try {
        const res = await gwCall<ApiKeyCreateResponse>(gw, "apikeys.create", {
          name,
          ...(expiresAt === null ? {} : { expiresAt }),
          ...(owner ? { scopes: ["completions", COMPLETIONS_OWNER_SCOPE] } : {}),
        });
        const token = res.token;
        if (!token) throw new Error("The runtime did not return a key.");
        setCreateOpen(false);
        // The stored record names the key from here on, so the show-once dialog
        // says what the list will say. The typed name is the fallback for a
        // runtime that answered with a token and nothing else.
        setCreatedKey({ name: res.record?.name ?? name, token });
        void refresh(true);
      } catch (e) {
        toast.error((e as Error).message);
      }
    },
    [gw, refresh],
  );

  const setKeyOwner = useCallback(
    async (id: string, owner: boolean) => {
      setSavingOwner(true);
      try {
        const res = await gwCall<{ record?: ApiKeyRecord }>(gw, "apikeys.setOwner", { id, owner });
        if (res.record) {
          const updated = res.record;
          setKeys((prev) => (prev ? prev.map((k) => (k.id === updated.id ? updated : k)) : prev));
        }
        toast.success(owner ? "Owner turned on for this key." : "Owner turned off for this key.");
        void refresh(true);
      } catch (e) {
        toast.error((e as Error).message);
      } finally {
        setSavingOwner(false);
      }
    },
    [gw, refresh],
  );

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

  const showSkeleton = useDelayedTrue(loading && keys === null && error === null, LOADER_DELAY_MS);
  const read: KeysReadState = {
    loaded: keys !== null,
    failedWith: keys === null ? error : null,
    showSkeleton,
    reading: loading,
    onRetry: () => void refresh(),
    query,
  };
  const modelCount = keysCount(read.loaded, query, modelKeys.length, shownModelKeys.length, ["key", "keys"]);
  const harnessCount = keysCount(read.loaded, query, harnessKeys.length, shownHarnessKeys.length, ["key", "keys"]);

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
          description={API_KEYS_PAGE_DESCRIPTION}
        />
      )}
    >
      <div className="space-y-12" data-api-keys-page data-assist-surface={`Admin › API keys › ${API_KEYS_TAB_LABELS[tab]}`}>
        {keys !== null && error !== null ? (
          <Notice tone="warning" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeTitle>Couldn&rsquo;t refresh the keys</NoticeTitle>
            <NoticeText>Showing them as last read. {error}</NoticeText>
            <NoticeEnd>
              <Button variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} disabled={loading} onClick={() => void refresh()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}

        {tab === "llm" ? (
          <>
            <section aria-labelledby="model-keys-heading" className="space-y-4">
              <SectionHeader
                headingId="model-keys-heading"
                title="LLM endpoint keys"
                count={modelCount ? <SectionCount {...modelCount} /> : undefined}
                testId="model-keys-header"
                description="Each key lets one app or script call your models through the LLM endpoints. Its full value shows once, when you create it."
                actions={
                  <Button variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs [@media(pointer:coarse)]:h-11" onClick={() => setCreateOpen(true)}>
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    New API key
                  </Button>
                }
              />
              <KeyListBody
                read={read}
                total={modelKeys.length}
                shown={shownModelKeys.length}
                empty={{
                  icon: KeyRound,
                  title: "No API keys yet",
                  description: "Create one with New API key to call your models from an app or script.",
                }}
              >
                {shownModelKeys.map((k) => (
                  <ModelKeyRow
                    key={k.id}
                    k={k}
                    spend={spendByKey.get(k.id)}
                    onSettings={isPlainCompletionsKey(k) ? () => setSettingsTargetId(k.id) : undefined}
                    onRevoke={() => setRevokeTarget(k)}
                  />
                ))}
              </KeyListBody>
            </section>

            {read.loaded ? (
              <SeatKeysSection
                keys={shownSeatKeys}
                total={seatKeys.length}
                query={query}
                onRevoke={(row) => setRevokeTarget(seatKeys.find((k) => k.id === row.id) ?? null)}
              />
            ) : null}

            <p className="max-w-2xl text-sm text-muted-foreground">
              Spend is the last {SPEND_WINDOW_DAYS} days; the calls behind it are on{" "}
              <Link to="/admin/usage/calls" className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
                Usage › API calls
              </Link>
              . The addresses these keys open are on{" "}
              <Link to="/admin/endpoints" className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
                LLM Endpoints
              </Link>
              .
            </p>
          </>
        ) : (
          <section aria-labelledby="harness-keys-heading" className="space-y-4" data-assist-surface="Admin › API keys › Harness access">
            <SectionHeader
              headingId="harness-keys-heading"
              title="Harness access (MCP)"
              count={harnessCount ? <SectionCount {...harnessCount} /> : undefined}
              testId="harness-keys-header"
              description={
                <>
                  Keys a coding harness such as Claude Code, Codex or Cursor connects with. Each one shows in Contacts as an
                  agent of its own, so what the harness says is never shown as yours. Connect one on the{" "}
                  <Link to={MCP_PAGE_PATH} className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
                    MCP page
                  </Link>
                  .
                </>
              }
              actions={
                <Button variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs [@media(pointer:coarse)]:h-11" onClick={() => setHarnessOpen(true)}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  New harness key
                </Button>
              }
            />
            <KeyListBody
              read={read}
              total={harnessKeys.length}
              shown={shownHarnessKeys.length}
              empty={{
                icon: TerminalSquare,
                title: "No harness keys yet",
                description: "Create one with New harness key to connect Claude Code, Codex, Cursor or VS Code to Player One.",
              }}
            >
              {shownHarnessKeys.map((k) => (
                <HarnessKeyRow key={k.id} k={k} onRevoke={() => setRevokeTarget(k)} />
              ))}
            </KeyListBody>
          </section>
        )}
      </div>

      <CreateKeyDialog open={createOpen} onOpenChange={setCreateOpen} onCreate={createKey} />
      <CreatedKeyDialog createdKey={createdKey} onClose={() => setCreatedKey(null)} />
      <KeySettingsDialog
        target={settingsTarget}
        saving={savingOwner}
        onClose={() => setSettingsTargetId(null)}
        onSetOwner={setKeyOwner}
      />
      <HarnessKeyDialog
        open={harnessOpen}
        onOpen={() => setHarnessOpen(true)}
        onClose={closeHarnessDialog}
        onLeave={() => setHarnessOpen(false)}
        keys={liveHarnessKeys}
        origin={origin}
        onKeysChanged={() => void refresh(true)}
        onUnsavedKeyChange={setHarnessKeyUnsaved}
      />
      <RevokeKeyDialog
        target={revokeTarget}
        revoking={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => void revokeKey()}
      />
    </PageShell>
  );
}
