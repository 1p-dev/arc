import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Download, FolderPlus, GitBranch, LayoutGrid, Loader2, Search as SearchIcon, Upload } from "lucide-react";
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
import ConnectStorageButton from "@/components/ConnectStorageButton";

export default function WorkspaceFiles() {
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const navigate = useNavigate();
  // Deep-link: `/workspaces/<id>?path=<dir>` opens the explorer at that
  // sub-directory. `?file=<path>` (full workspace-relative path including
  // filename) additionally auto-opens that file in the preview pane via
  // the explorer's `navigateTo` imperative method.
  const [searchParams] = useSearchParams();
  const initialPath = searchParams.get("path") ?? undefined;
  const initialFile = searchParams.get("file") ?? undefined;
  const initialFileOpenedRef = useRef(false);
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

  // Auto-open the deep-linked `?file=<path>` once the workspace is loaded
  // and the explorer is mounted. navigateTo handles file paths (detects an
  // extension, navigates to the parent dir, and queues a preview open).
  useEffect(() => {
    if (!initialFile || !detail || initialFileOpenedRef.current) return;
    initialFileOpenedRef.current = true;
    explorerRef.current?.navigateTo(initialFile);
  }, [initialFile, detail]);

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
      <PageShell maxWidth="full">
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-4">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading workspace...
        </div>
      </PageShell>
    );
  }

  if (!detail) {
    return (
      <PageShell maxWidth="full">
        <div className="flex items-center justify-center py-24 text-sm text-muted-foreground">
          Workspace not found.
        </div>
      </PageShell>
    );
  }

  const handleUploadClick = () => explorerRef.current?.triggerUpload();
  const handleNewFolderClick = () => explorerRef.current?.triggerCreateFolder();
  const handleDownloadClick = () => explorerRef.current?.downloadCurrentDirAsZip();

  const git = detail.git;
  const workspaceName = detail.workspace.name;

  return (
    <PageShell maxWidth="full">
      <div className="space-y-5">
        {/* Row 1 — Search + storage + new folder + grid toggle */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[280px]">
            <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-icon" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search file..."
              className="w-full h-11 rounded-full border border-border bg-card pl-11 pr-4 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
            />
          </div>
          <ConnectStorageButton workspaceId={workspaceId} onConnected={() => void loadDetail()} />
          <button
            type="button"
            onClick={handleNewFolderClick}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
          >
            <FolderPlus className="h-4 w-4" strokeWidth={2.5} />
            New folder
          </button>
          <button
            type="button"
            className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors"
            title="Grid view"
          >
            <LayoutGrid className="h-4 w-4" />
          </button>
          {/* Existing workspace-level actions (sync, delete, etc.) — kept as a 3-dot menu so power-user functions don't get lost. */}
          <WorkspaceActionsMenu
            workspace={detail.workspace}
            mounts={detail.mounts}
            syncing={syncingFromMenu}
            deleting={deletingFromMenu}
            onSyncAll={() => void handleMenuSyncAll()}
            onDelete={() => void handleMenuDelete()}
            onDownloadZip={handleDownloadClick}
            onUpload={handleUploadClick}
            onCreateFolder={handleNewFolderClick}
          />
        </div>

        {/* Row 2 — Workspace title (left) + Upload / Download (right) */}
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-[15px] font-bold text-foreground truncate min-w-0">
            Workspace <span className="text-brand-icon">{workspaceName}</span>
          </h2>
          {git && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <GitBranch className="h-3.5 w-3.5 text-[hsl(var(--status-done))]" />
              <span className="font-medium text-foreground">{git.branch ?? "detached HEAD"}</span>
              {git.dirty > 0 && (
                <span className="text-[hsl(var(--status-warn))]">{git.dirty} uncommitted change{git.dirty !== 1 ? "s" : ""}</span>
              )}
              {git.ahead > 0 && <span>{git.ahead} ahead</span>}
              {git.behind > 0 && <span>{git.behind} behind</span>}
            </div>
          )}
          <div className="ml-auto flex items-center gap-3">
            <button
              type="button"
              onClick={handleUploadClick}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
            >
              <Upload className="h-4 w-4" strokeWidth={2.25} />
              Upload
            </button>
            <button
              type="button"
              onClick={handleDownloadClick}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
            >
              <Download className="h-4 w-4" strokeWidth={2.25} />
              Download
            </button>
          </div>
        </div>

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
          workspaceName={detail.workspace.name}
          initialPath={initialPath}
          protectedPaths={detail.protectedPaths}
          protectedExact={detail.protectedExact}
        />
      </div>
    </PageShell>
  );
}
