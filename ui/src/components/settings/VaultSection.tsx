import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, AlertTriangle, LockKeyhole, Plus, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import {
  useAccessRequests,
  useTabNavigate,
  VaultRequestsPanels,
} from "@/components/settings/VaultAccessPanels";
import { VaultActivity } from "@/components/settings/vault/VaultActivity";
import { VaultDeleteDialog } from "@/components/settings/vault/VaultDeleteDialog";
import { VaultItemEditorDialog, type ItemEditorMode } from "@/components/settings/vault/VaultItemEditorDialog";
import { VaultItemRow } from "@/components/settings/vault/VaultItemRow";
import { VaultItemsSection, type VaultKindFilter } from "@/components/settings/vault/VaultItemsSection";
import { VaultOlderCredentials } from "@/components/settings/vault/VaultOlderCredentials";
import { useVaultDirectory } from "@/components/settings/vault/useVaultNames";
import {
  VAULT_BUTTON_CLASS,
  VaultBadge,
  VaultSectionSkeleton,
  vaultCount,
  vaultErrorMessage,
} from "@/components/settings/vault/vault-ui";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useProject } from "@/contexts/ProjectContext";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { cn } from "@/lib/utils";
import {
  createVaultApi,
  type VaultAuditRecord,
  type VaultItem,
  type VaultMigrationStatus,
  type VaultRuntimeStatus,
} from "@/gateway/vaultApi";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions, type AssistSurface } from "@/site-assist/SiteAssistContext";

const VAULT_ASSIST_DEFS = [
  defineAssist({
    id: "manage-vault-items",
    title: "Vault: Items",
    coverage: {
      level: "partial",
      notes:
        "The assistant can find safe metadata and work with vault references. Secret entry, value replacement, deletion and legacy migration confirmation stay in the UI.",
    },
    summary:
      "Items is the searchable inventory of encrypted credentials and secure notes. It shows safe metadata, " +
      "access, rotation and status, never stored values. Add secure item creates a native encrypted item, while " +
      "the migration panel inventories older credentials and moves them only after review.",
    skills: ["ui-vault"],
    panel: {
      autoOpen: true,
      title: "Vault items",
      placeholder: "Ask about credentials or secure notes…",
    },
    prompts: [
      {
        id: "vault-find-item",
        label: "Find a secure item",
        prompt: "Help me find the right secure item without revealing its stored value.",
      },
      {
        id: "vault-migration",
        label: "Check older credentials",
        prompt: "Check whether older credentials need moving into Arc's Vault, and explain the safe next step.",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-requests",
    title: "Vault: Requests",
    coverage: {
      level: "partial",
      notes:
        "The assistant can explain a request; approving or denying an operator-owned sharing decision is done here.",
    },
    summary:
      "Requests holds secure-item sharing changes waiting for an operator, including cross-project shares, blocks " +
      "and changes to operator-controlled items. Each row names its item. Review the exact item, authenticated " +
      "requester, recipient, scope and rights before approval. Unknown or inconsistent identities cannot be " +
      "approved. Capabilities, in their own section below, are what an agent may do rather than what it may read, " +
      "such as Process inspection; nobody holds one by default, each is approved through its own review, and each " +
      "is granted, seen and revoked per agent and project here. A link to a request that is no longer pending says " +
      "it was already approved, denied or expired.",
    skills: ["ui-vault"],
    prompts: [
      {
        id: "vault-review-request",
        label: "Explain a sharing request",
        mode: "draft",
        prompt: "Explain this vault sharing request and the effect of approving or denying it: ",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-activity",
    title: "Vault: Activity",
    coverage: { level: "info" },
    summary:
      "Activity shows append-only sharing history with exact principals, scopes, rights and active or revoked state, " +
      "plus the redacted use audit. Secret values are never recorded.",
    skills: ["ui-vault"],
    prompts: [
      {
        id: "vault-explain-activity",
        label: "Explain vault activity",
        prompt: "Explain how to read the sharing history and redacted audit information on this page.",
      },
    ],
  }),
] as const;

const VAULT_PAGE_SIZE = 50;

function useDebouncedValue(value: string, delayMs = 250): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);
  return debounced;
}

/** The vault is open: how many items it holds, what protects them and which key is in use. */
function VaultStatusLine({ status }: { status: Extract<VaultRuntimeStatus, { state: "unlocked" }> }) {
  return (
    <div
      data-vault-status
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-card px-4 py-3 text-xs text-muted-foreground shadow-surface sm:px-5"
    >
      <VaultBadge tone="success"><ShieldCheck aria-hidden="true" /> Unlocked</VaultBadge>
      <span>{vaultCount(status.itemCount, "item")} stored</span>
      <span aria-hidden="true" className="hidden sm:inline">·</span>
      <span>Protected by {status.protection.replaceAll("_", " ")}</span>
      <span aria-hidden="true" className="hidden sm:inline">·</span>
      <span>
        Key <code className="font-mono text-foreground" translate="no">{status.activeKeyId}</code>
      </span>
    </div>
  );
}

/** The vault cannot open: its key is missing. Restoring the key, never re-entering every value, is the fix. */
function VaultLockedState({
  status,
  working,
  onRetry,
}: {
  status: Extract<VaultRuntimeStatus, { state: "locked" }>;
  working: boolean;
  onRetry: () => void;
}) {
  return (
    <EmptyState
      size="lg"
      icon={LockKeyhole}
      title="Vault locked"
      description={(
        <>
          {vaultCount(status.itemCount, "item")} are stored here, but the vault can't open because its encryption key
          isn't available ({status.reason.replaceAll("_", " ")}). The key is kept apart from the vault, as a mounted file or
          an external KMS: restore it, then try again. Don't re-enter the credentials, and never store the key next to the
          vault itself.
        </>
      )}
      action={(
        <Button type="button" size="sm" variant="outline" className={VAULT_BUTTON_CLASS} onClick={onRetry} disabled={working}>
          <RefreshCw className={cn("h-3.5 w-3.5", working && "animate-spin")} aria-hidden="true" /> Try again
        </Button>
      )}
    />
  );
}

/**
 * The Vault list page's body for one tab: Items (the status, the secure items
 * and older credentials), Requests (item access and capabilities) or Activity
 * (sharing changes and the audit log). The page's header is drawn through
 * `renderHeader`, so its Refresh and Add secure item act on this body.
 */
export function VaultSection({
  assistSurface = "tab",
  tab,
  onPendingCount,
  renderHeader,
}: {
  assistSurface?: AssistSurface;
  tab: "items" | "requests" | "activity";
  /** Reports the pending-request count so the page can badge its Requests tab. */
  onPendingCount?: (count: number) => void;
  /** The page's header, given the actions this tab puts in it. */
  renderHeader?: (actions: ReactNode) => ReactNode;
}) {
  useAssistDefinitions(VAULT_ASSIST_DEFS, `manage-vault-${tab}`, assistSurface);
  const gateway = useGateway();
  const navigate = useNavigate();
  const { projects, selectedProjectId } = useProject();
  const { status: connectionStatus } = useGatewayStatus();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const queryClient = useQueryClient();
  const [runtimeStatus, setRuntimeStatus] = useState<VaultRuntimeStatus | null>(null);
  const [migration, setMigration] = useState<VaultMigrationStatus | null>(null);
  const [audit, setAudit] = useState<VaultAuditRecord[]>([]);
  const [searchParams] = useSearchParams();
  // The search is the header's shared filter. A `?query=` link (a tag on an
  // item's page) seeds it once; until then the link's words stand in for it,
  // so the first read already asks for them.
  const { query: headerQuery, setQuery } = useHeaderSearch();
  const seededQuery = searchParams.get("query") ?? "";
  const [seedApplied, setSeedApplied] = useState(seededQuery === "");
  useLayoutEffect(() => {
    if (seedApplied) return;
    setQuery(seededQuery);
    setSeedApplied(true);
  }, [seedApplied, seededQuery, setQuery]);
  const query = seedApplied ? headerQuery : seededQuery;
  const [kindFilter, setKindFilter] = useState<VaultKindFilter>("all");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ mode: ItemEditorMode; item?: VaultItem } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [allProjects, setAllProjects] = useState(true);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const debouncedQuery = useDebouncedValue(query.trim());
  const highlightRequestId = searchParams.get("request");
  const setTab = useTabNavigate("/admin/vault", "items");

  const access = useAccessRequests({ allProjects, highlightId: highlightRequestId });
  // The page draws the tab strip, so it needs this count for the Requests badge.
  const pendingCount = access.requests.length;
  useEffect(() => {
    onPendingCount?.(pendingCount);
  }, [onPendingCount, pendingCount]);

  const deleteReferencesQuery = useQuery({
    queryKey: ["vault", "references", selectedProjectId, deleteTarget?.ref.id],
    queryFn: () => {
      if (!deleteTarget) throw new Error("No secure item selected");
      return api.references(deleteTarget.ref);
    },
    enabled: deleteTarget !== null,
    retry: false,
  });

  const deleteGrantsQuery = useQuery({
    queryKey: ["vault", "grants", selectedProjectId, deleteTarget?.ref.id],
    queryFn: () => {
      if (!deleteTarget) throw new Error("No secure item selected");
      return api.grants(deleteTarget.ref);
    },
    enabled: deleteTarget !== null,
    retry: false,
  });
  const principalDirectory = useVaultDirectory();

  const itemsQuery = useInfiniteQuery({
    queryKey: ["vault", "items", selectedProjectId, debouncedQuery, kindFilter],
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      api.items({
        limit: VAULT_PAGE_SIZE,
        ...(debouncedQuery ? { query: debouncedQuery } : {}),
        ...(kindFilter !== "all" ? { kind: kindFilter } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: connectionStatus === "connected" && runtimeStatus?.state === "unlocked",
    staleTime: 5_000,
    retry: 1,
  });

  const items = useMemo(() => {
    const byId = new Map<string, VaultItem>();
    for (const page of itemsQuery.data?.pages ?? []) {
      for (const item of page.items) byId.set(item.ref.id, item);
    }
    return [...byId.values()];
  }, [itemsQuery.data]);
  const totalItems = itemsQuery.data?.pages[0]?.total ?? 0;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = itemsQuery;
  const loadNextPage = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  useInfiniteSentinel(
    sentinelRef,
    null,
    loadNextPage,
    Boolean(hasNextPage) && !isFetchingNextPage,
  );

  const load = useCallback(async () => {
    if (connectionStatus !== "connected") return;
    setLoading(true);
    setLoadError(null);
    try {
      const nextStatus = await api.status();
      setRuntimeStatus(nextStatus);
      if (nextStatus.state === "locked") {
        setMigration(null);
        setAudit([]);
        return;
      }
      const [nextMigration, nextAudit] = await Promise.all([api.migrationStatus(), api.audit()]);
      setMigration(nextMigration);
      setAudit(nextAudit);
    } catch (error) {
      setLoadError(vaultErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [api, connectionStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshItemsAndOverview = useCallback(async () => {
    await Promise.all([
      load(),
      queryClient.resetQueries({ queryKey: ["vault", "items"] }),
    ]);
  }, [load, queryClient]);

  async function deleteItem(force = false) {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.delete(deleteTarget.ref, { force });
      setDeleteTarget(null);
      await refreshItemsAndOverview();
      toast.success(force ? "Item force deleted" : "Item deleted");
    } catch (error) {
      toast.error(`Couldn't delete the item: ${vaultErrorMessage(error)}`);
      if (!force) void deleteReferencesQuery.refetch();
    } finally {
      setDeleting(false);
    }
  }

  async function runMigration(action: "refresh" | "import") {
    if (action === "import" && !window.confirm("Import the credentials we found into the encrypted vault? The originals stay where they are.")) return;
    setWorking(true);
    try {
      const result =
        action === "refresh" ? await api.migrationStatus() : await api.migrationImport();
      setMigration(result);
      await refreshItemsAndOverview();
      toast.success(action === "refresh" ? "Check complete" : "Credentials imported");
    } catch (error) {
      toast.error(`${action === "refresh" ? "Couldn't check for older credentials" : "Couldn't import credentials"}: ${vaultErrorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  async function reloadKeys() {
    setWorking(true);
    try {
      setRuntimeStatus(await api.reloadKeys());
      await refreshItemsAndOverview();
      toast.success("Key reloaded");
    } catch (error) {
      toast.error(`Couldn't unlock the vault: ${vaultErrorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  const connected = connectionStatus === "connected";
  const firstLoad = loading && !runtimeStatus;
  const showSkeleton = useDelayedTrue(firstLoad && connected, LOADER_DELAY_MS);
  const showItemsSkeleton = useDelayedTrue(itemsQuery.isPending && runtimeStatus?.state === "unlocked", LOADER_DELAY_MS);
  const unlocked = runtimeStatus?.state === "unlocked" ? runtimeStatus : null;
  // The empty state offers Add secure item itself, so the header leaves it out
  // while it shows (ui-design).
  const vaultEmpty = unlocked?.itemCount === 0 && !itemsQuery.isPending && items.length === 0 && query === "" && kindFilter === "all";
  const refreshing = loading || itemsQuery.isFetching;

  const headerActions = tab === "items" && unlocked ? (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={VAULT_BUTTON_CLASS}
        onClick={() => void refreshItemsAndOverview()}
        disabled={refreshing}
      >
        <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden="true" /> Refresh
      </Button>
      {vaultEmpty ? null : (
        <Button type="button" size="sm" className={VAULT_BUTTON_CLASS} onClick={() => setEditor({ mode: "create" })}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add secure item
        </Button>
      )}
    </>
  ) : null;

  let body: ReactNode;
  if (firstLoad && !loadError) {
    body = showSkeleton ? <VaultSectionSkeleton label="Loading the vault" /> : null;
  } else if (!runtimeStatus && loadError) {
    body = (
      <EmptyState
        size="lg"
        icon={AlertCircle}
        title="Couldn't open the vault"
        description={loadError}
        action={(
          <Button type="button" size="sm" variant="outline" className={VAULT_BUTTON_CLASS} disabled={loading} onClick={() => void load()}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} aria-hidden="true" /> Try again
          </Button>
        )}
      />
    );
  } else if (runtimeStatus?.state === "locked") {
    body = <VaultLockedState status={runtimeStatus} working={working} onRetry={() => void reloadKeys()} />;
  } else if (tab === "items") {
    body = (
      <>
        {access.requests.length > 0 && (
          <Notice tone="warning" accent>
            <AlertTriangle aria-hidden="true" />
            <NoticeText>{vaultCount(access.requests.length, "sharing request")} waiting for a decision.</NoticeText>
            <NoticeEnd>
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-sm font-medium text-foreground underline underline-offset-2 [@media(pointer:coarse)]:min-h-11"
                onClick={() => setTab("requests")}
              >
                Review
              </Button>
            </NoticeEnd>
          </Notice>
        )}
        {unlocked ? <VaultStatusLine status={unlocked} /> : null}
        <VaultItemsSection
          rows={items.map((item) => (
            <VaultItemRow
              key={item.ref.id}
              item={item}
              projectName={item.projectId ? projectNames.get(item.projectId) ?? item.projectId : "Unassigned"}
              api={api}
              onChanged={refreshItemsAndOverview}
              onEdit={() => setEditor({ mode: "edit", item })}
              onRotate={() => setEditor({ mode: "rotate", item })}
              onDetails={() => navigate(`/admin/vault/${encodeURIComponent(item.ref.id)}`)}
              onDelete={() => setDeleteTarget(item)}
              onSearch={setQuery}
            />
          ))}
          shown={items.length}
          matching={totalItems}
          stored={unlocked?.itemCount ?? totalItems}
          query={debouncedQuery}
          kindFilter={kindFilter}
          onKindFilterChange={setKindFilter}
          onClearFilters={() => {
            setQuery("");
            setKindFilter("all");
          }}
          onAdd={() => setEditor({ mode: "create" })}
          showSkeleton={showItemsSkeleton}
          pending={itemsQuery.isPending}
          error={itemsQuery.error}
          retrying={itemsQuery.isFetching}
          onRetry={() => void itemsQuery.refetch()}
          loadingMore={itemsQuery.isFetchingNextPage}
          sentinelRef={sentinelRef}
        />
        <VaultOlderCredentials migration={migration} busy={working} onRefresh={() => runMigration("refresh")} onImport={() => runMigration("import")} />
      </>
    );
  } else if (tab === "requests") {
    body = (
      <VaultRequestsPanels
        access={access}
        highlightId={highlightRequestId}
        allProjects={allProjects}
        onAllProjectsChange={setAllProjects}
      />
    );
  } else {
    body = <VaultActivity projectId={selectedProjectId} items={items} audit={audit} />;
  }

  return (
    <div className="space-y-8">
      {renderHeader?.(headerActions)}
      <div
        className="space-y-10"
        data-vault-page
        data-assist-surface={`Vault > ${{ items: "Items", requests: "Requests", activity: "Activity" }[tab]}`}
      >
        {!connected ? (
          <Notice tone="danger" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeText>Arc is not connected right now, so the vault cannot be read.</NoticeText>
          </Notice>
        ) : runtimeStatus && loadError ? (
          <Notice tone="warning" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeText>Couldn't refresh ({loadError}). Showing what the vault said last.</NoticeText>
          </Notice>
        ) : null}
        {body}
      </div>

      <VaultItemEditorDialog
        api={api}
        mode={editor?.mode ?? "create"}
        item={editor?.item}
        open={editor !== null}
        onOpenChange={(open) => { if (!open) setEditor(null); }}
        onSaved={refreshItemsAndOverview}
      />
      <VaultDeleteDialog
        target={deleteTarget}
        references={deleteReferencesQuery.data}
        grants={deleteGrantsQuery.data}
        directory={principalDirectory}
        checking={deleteReferencesQuery.isPending}
        checkFailed={deleteReferencesQuery.isError}
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onDelete={(force) => void deleteItem(force)}
      />
    </div>
  );
}
