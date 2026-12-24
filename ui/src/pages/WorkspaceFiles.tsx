import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Download, FolderPlus, Loader2, Search as SearchIcon, Upload, X } from "lucide-react";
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
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import { PageBackButton } from "@/components/shell/PageBackButton";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import WorkspaceActionsMenu from "@/components/workspace/WorkspaceActionsMenu";
import FoldPanel from "@/components/workspace/FoldPanel";
import CloudFoldersDialog from "@/components/workspace/CloudFoldersDialog";
import CloudMountsPanel from "@/components/workspace/CloudMountsPanel";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { workspaceDeletedNotice, workspaceDeleteQuestion } from "@/lib/workspace-delete";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";

type WorkspaceTab = "files" | "cloud" | "knowledge" | "projects";

const WORKSPACE_TABS: Array<{ key: WorkspaceTab; label: string }> = [
  { key: "files", label: "Files" },
  { key: "cloud", label: "Cloud sync" },
  { key: "knowledge", label: "Knowledge" },
  { key: "projects", label: "Projects" },
];

function isWorkspaceTab(v: string | null): v is WorkspaceTab {
  return v === "files" || v === "cloud" || v === "knowledge" || v === "projects";
}

const WORKSPACE_ASSIST_DEFS = [
  defineAssist({
    id: "workspace-files",
    title: "Workspace: Files",
    coverage: {
      level: "partial",
      notes:
        "The assistant can read, write, edit, search and preview workspace files. Uploading from or downloading to the operator's device is done on the page.",
    },
    summary:
      "Files browses this Workspace, previews and searches its contents, and supports upload, download, folders " +
      "and file editing. The assistant can do the file work directly with the workspace tools.",
    skills: ["ui-workspaces"],
    panel: {
      title: "Workspace files",
      placeholder: "Ask about the files in this workspace…",
    },
    prompts: [
      {
        id: "search-this-workspace",
        label: "Search these files",
        mode: "draft",
        prompt: "Search this workspace for: ",
      },
      {
        id: "summarise-workspace",
        label: "What's in here?",
        prompt: "List what's in this workspace and give me a short summary of it.",
      },
    ],
  }),
  defineAssist({
    id: "workspace-cloud",
    title: "Workspace: Cloud sync",
    coverage: {
      level: "partial",
      notes:
        "OAuth cloud drives can be connected and synced through the workspace cloud tools. WebDAV, S3 and SFTP credentials are entered on the page.",
    },
    summary:
      "Cloud sync shows the cloud folders mounted into this Workspace, their direction, last result and live " +
      "progress. It can sync now, run a full resync, attach another folder or detach one while keeping local files.",
    skills: ["ui-workspaces"],
    prompts: [
      {
        id: "check-cloud-sync",
        label: "Check cloud sync",
        prompt: "Check this Workspace's cloud folders and help fix anything that is not syncing.",
      },
      {
        id: "connect-cloud-folder",
        label: "Connect a cloud folder",
        prompt: "Help me connect a cloud folder to this Workspace.",
      },
    ],
  }),
  defineAssist({
    id: "workspace-knowledge",
    title: "Workspace: Knowledge",
    coverage: {
      level: "partial",
      notes:
        "The assistant can inspect and search an attached Fold source. Indexing an unindexed Workspace is the operator's button on this tab.",
    },
    summary:
      "Knowledge shows the Fold semantic index over this Workspace. The binding makes file content available to " +
      "semantic search and shows source health, indexed content and matching results.",
    skills: ["ui-workspaces"],
    prompts: [
      {
        id: "check-workspace-knowledge",
        label: "Check the knowledge index",
        prompt: "Check this Workspace's knowledge index and explain anything that needs attention.",
      },
    ],
  }),
  defineAssist({
    id: "workspace-projects",
    title: "Workspace: Projects",
    coverage: {
      level: "partial",
      notes:
        "Project connections can be inspected and managed with the project context tools when this agent has operator access.",
    },
    summary:
      "Projects controls which projects can use this standalone Workspace and whether each project may only use " +
      "its files or may also update them. Agent-owned and Memory-Space-owned Workspaces follow their owner.",
    skills: ["ui-workspaces"],
    prompts: [
      {
        id: "explain-workspace-projects",
        label: "Explain project access",
        prompt: "Explain which projects use this Workspace and what each project is allowed to do.",
      },
    ],
  }),
] as const;

export default function WorkspaceFiles() {
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const navigate = useNavigate();
  // Deep-link: `/workspaces/<id>?path=<dir>` opens the explorer at that
  // sub-directory. `?file=<path>` (full workspace-relative path including
  // filename) additionally opens that file as a tab beside the page via
  // the explorer's `navigateTo` imperative method; `?line=120-160` (or a
  // single line) scrolls that preview to the range -- the shape search hits
  // carry. `?tab=` picks the tab; file/path deep-links imply the Files tab.
  const [searchParams, setSearchParams] = useSearchParams();
  const initialPath = searchParams.get("path") ?? undefined;
  const initialFile = searchParams.get("file") ?? undefined;
  const lineParam = searchParams.get("line") ?? undefined;
  const initialLine = (() => {
    if (!lineParam) return undefined;
    const m = /^(\d+)(?:-(\d+))?$/.exec(lineParam.trim());
    if (!m) return undefined;
    return { line: Number(m[1]), lineEnd: m[2] != null ? Number(m[2]) : undefined };
  })();
  const tabParam = searchParams.get("tab");
  const tab: WorkspaceTab = initialFile ? "files" : isWorkspaceTab(tabParam) ? tabParam : "files";
  useAssistDefinitions(WORKSPACE_ASSIST_DEFS, `workspace-${tab}`, "tab");
  const setTab = (key: WorkspaceTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", key);
      // A consumed ?file= deep link would otherwise pin the Files tab forever
      // (tab derivation prefers it) -- drop it once the operator moves on.
      next.delete("file");
      next.delete("line");
      return next;
    }, { replace: true });
  };
  const openedFileKeyRef = useRef<string | null>(null);
  const api = useJobsApi();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    scopeProjectId,
    lastProjectId,
  } = useProject();
  // Remotes are filtered by project ACCESS, not by view scope: the runtime
  // drops every connection-backed remote when no project is named. With
  // Projects disabled there is no scope to send, so name the concrete project
  // those remotes were created under, exactly as this page did before the
  // global scope landed. Otherwise cloud storage silently vanishes here.
  const remoteScopeProjectId = projectsEnabled ? scopeProjectId : lastProjectId;
  const projectScopeKey = projectScopeReady ? scopeProjectId ?? "all-projects" : "pending";
  const workspaceRequestKey = `${projectScopeKey}\u0000workspace:${workspaceId ?? ""}`;
  const { status } = useGatewayStatus();
  const { query: searchQuery, setQuery: setSearchQuery } = useHeaderSearch();
  const explorerRef = useRef<WorkspaceExplorerHandle>(null);

  const setPageSubtitle = useSetPageSubtitle(`/workspaces/${workspaceId ?? ""}`);

  const [detail, setDetail] = useState<NamedWorkspaceDetail | null>(null);
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedScopeKey, setLoadedScopeKey] = useState("");
  const activeScopeKeyRef = useRef(workspaceRequestKey);
  activeScopeKeyRef.current = workspaceRequestKey;
  const [syncRevision, setSyncRevision] = useState(0);
  const [syncingFromMenu, setSyncingFromMenu] = useState(false);
  const [deletingFromMenu, setDeletingFromMenu] = useState(false);
  // Cloud-folder chooser; connecting an account only authorises it, folders
  // are attached through this dialog (optionally pre-scoped to a new remote).
  const [cloudDialogRemoteId, setCloudDialogRemoteId] = useState<string | null>(null);
  const [cloudDialogOpen, setCloudDialogOpen] = useState(false);

  // Redirect if no workspace ID
  useEffect(() => {
    if (!workspaceId) navigate("/workspaces", { replace: true });
  }, [workspaceId, navigate]);

  // Load workspace detail and remotes
  const loadDetail = useCallback(async () => {
    if (!workspaceId || !projectScopeReady) return;
    const requestedScopeKey = workspaceRequestKey;
    setLoading(true);
    try {
      const [d, rm] = await Promise.all([
        api.getNamedWorkspace(workspaceId),
        api.listRemotes(undefined, remoteScopeProjectId),
      ]);
      if (activeScopeKeyRef.current !== requestedScopeKey) return;
      setDetail(d);
      setRemotes(rm);
      setLoadedScopeKey(requestedScopeKey);
    } catch (error) {
      if (activeScopeKeyRef.current === requestedScopeKey) {
        setDetail(null);
        setRemotes([]);
        setLoadedScopeKey(requestedScopeKey);
        toast.error(error instanceof Error ? error.message : "Failed to load workspace.");
      }
    } finally {
      if (activeScopeKeyRef.current === requestedScopeKey) setLoading(false);
    }
  }, [api, projectScopeReady, remoteScopeProjectId, workspaceId, workspaceRequestKey]);

  useEffect(() => {
    if (status === "connected") void loadDetail();
  }, [status, loadDetail]);

  // Auto-open the deep-linked `?file=<path>` once the workspace is loaded
  // and the explorer is mounted. navigateTo resolves the target in its parent
  // directory (opening a file preview tab, or falling back to the folder view
  // if an old slash-less link points at a folder).
  // Keyed (not once-only) so a NEW file/line deep link on the same mounted
  // page opens again, while re-renders of the same link don't re-open it.
  useEffect(() => {
    if (!initialFile || !detail) return;
    const key = `${initialFile}|${lineParam ?? ""}`;
    if (openedFileKeyRef.current === key) return;
    openedFileKeyRef.current = key;
    explorerRef.current?.navigateTo(initialFile, initialLine);
    // initialLine derives from lineParam (already in the key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFile, lineParam, detail]);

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
    if (!window.confirm(workspaceDeleteQuestion(detail.workspace.name))) return;
    setDeletingFromMenu(true);
    try {
      const notice = workspaceDeletedNotice(
        detail.workspace.name,
        await api.deleteNamedWorkspace(detail.workspace.id),
      );
      toast[notice.tone](notice.text);
      navigate("/workspaces", { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete workspace.");
      setDeletingFromMenu(false);
    }
  }, [detail, api, navigate]);

  // Files open as tabs beside the page, kept per workspace in this browser (private-repo/1p/plans/panels/ ruling 35).
  const withTabs = (content: ReactNode) => (
    <PageWithTabs
      scope={workspaceId ? `workspace:${workspaceId}` : null}
      files={workspaceId && detail ? { workspaceId, title: detail.workspace.name } : null}
    >
      {content}
    </PageWithTabs>
  );

  if (!projectScopeReady || loadedScopeKey !== workspaceRequestKey || (loading && !detail)) {
    return withTabs(
      <PageShell>
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-4">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading workspace...
        </div>
      </PageShell>,
    );
  }

  if (!detail) {
    return withTabs(
      <PageShell>
        <div className="flex items-center justify-center py-24 text-sm text-muted-foreground">
          Workspace not found.
        </div>
      </PageShell>,
    );
  }

  const handleUploadClick = () => explorerRef.current?.triggerUpload();
  const handleNewFolderClick = () => explorerRef.current?.triggerCreateFolder();
  const handleDownloadClick = () => explorerRef.current?.downloadCurrentDirAsZip();

  const workspaceName = detail.workspace.name;
  const mountCount = (detail.mounts ?? []).length;
  const failingMounts = (detail.mounts ?? []).filter((m) => m.lastSync?.status === "failed").length;

  return withTabs(
    <PageShell>
      <div
        className="space-y-4"
        data-assist-surface={`Workspace > ${WORKSPACE_TABS.find((item) => item.key === tab)?.label ?? "Files"}`}
      >
        {/* Header — title + workspace-level actions. The page carries its
            own way back to the list at every width, where the top bar used to
            (private-repo/1p/plans/ui-shell/, B1 as overturned). */}
        <div className="flex flex-wrap items-center gap-3">
          <PageBackButton to="/workspaces" label="Back to Workspaces" />
          <h2 className="text-[15px] font-bold text-foreground truncate min-w-0">
            Workspace <span className="text-brand-icon">{workspaceName}</span>
          </h2>
        </div>

        {/* Tabs — same underline style as the Active page. The workspace's menu
            ends the row, as the Jobs and Agents pages end theirs (operator, 2026-10-27). */}
        <ResponsiveTabHeader
          className="bg-transparent px-0 sm:px-0"
          persistentActions={(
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
          )}
        >
          {WORKSPACE_TABS.filter((t) => projectsEnabled || t.key !== "projects").map((t) => {
            const badge =
              t.key === "cloud" && failingMounts > 0
                ? <span className="text-destructive">{failingMounts}</span>
                : t.key === "cloud" && mountCount > 0
                  ? <span className="text-muted-foreground">{mountCount}</span>
                  : null;
            return (
              <ResponsiveTab
                key={t.key}
                active={tab === t.key}
                onClick={() => setTab(t.key)}
              >
                {t.label}
                {badge}
              </ResponsiveTab>
            );
          })}
        </ResponsiveTabHeader>

        {/* Files — kept mounted (hidden) across tab switches so browse state,
            selection, and the preview pane survive a trip to another tab. */}
        <div className={tab === "files" ? "space-y-4" : "hidden"}>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-icon" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search files by name or content..."
                className="w-full h-10 rounded-full border border-border bg-card pl-11 pr-10 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleNewFolderClick}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
              >
                <FolderPlus className="h-4 w-4" strokeWidth={2.5} />
                <span className="hidden sm:inline">New folder</span>
              </button>
              <button
                type="button"
                onClick={handleUploadClick}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
              >
                <Upload className="h-4 w-4" strokeWidth={2.25} />
                <span className="hidden sm:inline">Upload</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadClick}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
              >
                <Download className="h-4 w-4" strokeWidth={2.25} />
                <span className="hidden sm:inline">Download</span>
              </button>
            </div>
          </div>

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

        {/* Cloud sync — connected accounts + synced folders with status */}
        {tab === "cloud" && workspaceId && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-muted-foreground flex-1 min-w-[240px]">
                Connect a cloud account, then choose which of its folders sync into this workspace.
              </p>
              <ConnectStorageButton
                onConnected={() => void loadDetail()}
                onRemoteConnected={(remote) => {
                  setCloudDialogRemoteId(remote.id);
                  setCloudDialogOpen(true);
                }}
              />
            </div>
            <CloudMountsPanel
              workspaceId={workspaceId}
              mounts={detail.mounts ?? []}
              remotes={remotes}
              onAddFolders={() => {
                setCloudDialogRemoteId(null);
                setCloudDialogOpen(true);
              }}
              onChanged={() => void loadDetail()}
              onOpenFolder={(path) => {
                // The explorer stays mounted across tabs, so drive it in place.
                setTab("files");
                explorerRef.current?.navigateTo(path, { directory: true });
              }}
            />
          </div>
        )}

        {/* Knowledge — Fold semantic indexing for this workspace */}
        {tab === "knowledge" && workspaceId && (
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <FoldPanel
              workspaceId={workspaceId}
              workspaceName={detail.workspace.name}
              onIndexed={() => void loadDetail()}
              foldProjectId={detail.workspace.foldProjectId}
              foldSubdir={detail.workspace.foldSubdir}
              onOpenFile={(path, line) => {
                // The explorer stays mounted across tabs, so drive it
                // imperatively -- no URL round-trip needed for in-page opens.
                setTab("files");
                explorerRef.current?.navigateTo(
                  path,
                  line ? { line: line.start, lineEnd: line.end } : undefined,
                );
              }}
              defaultExpanded
            />
          </div>
        )}

        {tab === "projects" && workspaceId && (
          <EntityProjectsTab
            entityType="workspace"
            entityId={workspaceId}
            entityLabel="this workspace"
            ownerAgentId={detail.workspace.agentId ?? null}
          />
        )}

        {workspaceId && (
          <CloudFoldersDialog
            open={cloudDialogOpen}
            workspaceId={workspaceId}
            remotes={remotes}
            mounts={detail.mounts ?? []}
            initialRemoteId={cloudDialogRemoteId ?? undefined}
            onClose={() => setCloudDialogOpen(false)}
            onChanged={() => void loadDetail()}
          />
        )}
      </div>
    </PageShell>,
  );
}
