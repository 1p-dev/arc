import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FolderPlus, GitBranch, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
  type OrchestrationEvent,
} from "@/gateway/jobsApi";
import { useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useSetPageSubtitle } from "@/contexts/PageSubtitleContext";
import PageShell from "@/components/PageShell";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import WorkspaceActionsMenu from "@/components/workspace/WorkspaceActionsMenu";
import FoldPanel from "@/components/workspace/FoldPanel";

export default function WorkspaceFiles() {
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const navigate = useNavigate();
  // Deep-link: `/workspaces/<id>?path=<dir>` opens the explorer at that
  // sub-directory. Used by the Flow Library to link to a flow's folder.
  const [searchParams] = useSearchParams();
  const initialPath = searchParams.get("path") ?? undefined;
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const { query: searchQuery, setQuery: setSearchQuery } = useHeaderSearch();
  const explorerRef = useRef<WorkspaceExplorerHandle>(null);

  const setPageSubtitle = useSetPageSubtitle(`/workspaces/${workspaceId ?? ""}`);

  const [detail, setDetail] = useState<NamedWorkspaceDetail | null>(null);
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncRevision, setSyncRevision] = useState(0);
  const [syncingFromMenu, setSyncingFromMenu] = useState(false);
  const [deletingFromMenu, setDeletingFromMenu] = useState(false);

  // Redirect if no workspace ID
  useEffect(() => {
    if (!workspaceId) navigate("/workspaces", { replace: true });
  }, [workspaceId, navigate]);

  // Load workspace detail and remotes
  const loadDetail = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    try {
      const [d, rm] = await Promise.all([
        api.getNamedWorkspace(workspaceId),
        api.listRemotes(),
      ]);
      setDetail(d);
      setRemotes(rm);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load workspace.");
    } finally {
      setLoading(false);
    }
  }, [api, workspaceId]);

  useEffect(() => {
    if (status === "connected") void loadDetail();
  }, [status, loadDetail]);

  // Push workspace name into Layout header subtitle
  useEffect(() => {
    if (detail?.workspace) setPageSubtitle(detail.workspace.name);
  }, [detail?.workspace, setPageSubtitle]);

  // Live events
  useOrchestrationEvents(
    useCallback((event: OrchestrationEvent) => {
      if (!workspaceId) return;
      const eventWsId = event.workspaceId ?? event.entityId;
      if (eventWsId !== workspaceId) return;

      if (event.type === "workspace.updated") {
        void loadDetail();
        return;
      }
      if (event.type === "workspace.deleted") {
        navigate("/workspaces", { replace: true });
        return;
      }
      if (event.type === "workspace.files.updated") {
        setSyncRevision((v) => v + 1);
        void loadDetail();
      }
    }, [workspaceId, loadDetail, navigate]),
  );

  // Actions menu handlers
  const handleMenuSyncAll = useCallback(async () => {
    if (!detail || (detail.mounts ?? []).length === 0) {
      toast.error("No cloud folders to sync.");
      return;
    }
    setSyncingFromMenu(true);
    try {
      const results = await api.syncWorkspaceAll(detail.workspace.id);
      const failed = results.filter((r) => r.status === "failed");
      const succeeded = results.filter((r) => r.status === "done");
      if (succeeded.length > 0) {
        setSyncRevision((r) => r + 1);
        void loadDetail();
      }
      if (failed.length === 0) {
        toast.success(`Synced all ${results.length} folder${results.length !== 1 ? "s" : ""}.`);
      } else {
        for (const f of failed) {
          toast.error(`Sync failed — ${f.mountId}${f.error ? `: ${f.error.slice(0, 120)}` : ""}`);
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Sync failed.");
    } finally {
      setSyncingFromMenu(false);
    }
  }, [detail, api, loadDetail]);

  const handleMenuDelete = useCallback(async () => {
    if (!detail) return;
    if (
      !window.confirm(
        `Delete workspace "${detail.workspace.name}"? This removes all configured cloud folders (local files are not deleted).`,
      )
    )
      return;
    setDeletingFromMenu(true);
    try {
      await api.deleteNamedWorkspace(detail.workspace.id);
      toast.success(`Deleted "${detail.workspace.name}".`);
      navigate("/workspaces", { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete workspace.");
      setDeletingFromMenu(false);
    }
  }, [detail, api, navigate]);

  if (loading && !detail) {
    return (
      <PageShell>
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-4">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading workspace...
        </div>
      </PageShell>
    );
  }

  if (!detail) {
    return (
      <PageShell>
        <div className="flex items-center justify-center py-24 text-sm text-muted-foreground">
          Workspace not found.
        </div>
      </PageShell>
    );
  }

  const headerActions = (
    <>
      {/* Aligned with the size column (w-20) */}
      <button
        type="button"
        onClick={() => explorerRef.current?.triggerUpload()}
        className="hidden md:inline-flex items-center justify-end gap-1 w-20 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
      >
        <Upload className="h-3.5 w-3.5" />
        Upload
      </button>
      {/* Aligned with the date column (w-28) */}
      <button
        type="button"
        onClick={() => explorerRef.current?.triggerCreateFolder()}
        className="hidden md:inline-flex items-center justify-end gap-1 w-28 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
      >
        <FolderPlus className="h-3.5 w-3.5" />
        New Folder
      </button>
      {/* Aligned with the 3-dot menu column (w-8) */}
      <div className="w-8 flex items-center justify-center flex-shrink-0">
        <WorkspaceActionsMenu
          workspace={detail.workspace}
          mounts={detail.mounts}
          syncing={syncingFromMenu}
          deleting={deletingFromMenu}
          onSyncAll={() => void handleMenuSyncAll()}
          onDelete={() => void handleMenuDelete()}
          onDownloadZip={() => explorerRef.current?.downloadCurrentDirAsZip()}
          onUpload={() => explorerRef.current?.triggerUpload()}
          onCreateFolder={() => explorerRef.current?.triggerCreateFolder()}
        />
      </div>
    </>
  );

  const git = detail.git;

  return (
    <PageShell>
      {git && (
        <div className="flex items-center gap-2 px-1 py-1.5 text-xs text-muted-foreground">
          <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
          <span className="font-medium text-foreground">{git.branch ?? "detached HEAD"}</span>
          {git.dirty > 0 && (
            <span className="text-orange-500">{git.dirty} uncommitted change{git.dirty !== 1 ? "s" : ""}</span>
          )}
          {git.ahead > 0 && <span>{git.ahead} ahead</span>}
          {git.behind > 0 && <span>{git.behind} behind</span>}
        </div>
      )}
      {workspaceId && (
        <FoldPanel
          workspaceId={workspaceId}
          workspaceName={detail.workspace.name}
          workspaceSlug={detail.workspace.slug}
          foldProjectId={detail.workspace.foldProjectId}
          onAttached={() => void loadDetail()}
        />
      )}
      <WorkspaceExplorer
        ref={explorerRef}
        namedWorkspaceId={workspaceId}
        mounts={detail.mounts}
        remotes={remotes}
        onMountsChanged={() => void loadDetail()}
        syncRevision={syncRevision}
        searchQuery={searchQuery}
        onSearchClear={() => setSearchQuery("")}
        mode="full"
        hideToolbar
        headerActions={headerActions}
        workspaceName={detail.workspace.name}
        initialPath={initialPath}
        protectedPaths={detail.protectedPaths}
        protectedExact={detail.protectedExact}
      />
    </PageShell>
  );
}
