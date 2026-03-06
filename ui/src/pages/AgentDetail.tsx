import { useParams, useNavigate } from "react-router-dom";
import { Pencil, X, Loader2, Search, Check, Brain, ChevronLeft, ChevronRight, Clock, FolderOpen, Camera } from "lucide-react";
import { useContext, useState, useCallback, useEffect, useMemo, useRef } from "react";
import PageShell from "@/components/PageShell";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast } from "sonner";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { AvatarUpload } from "@/components/AvatarUpload";
import { useAgentList, useAgentFiles, saveAgentFile, useModelList, updateAgent, useAgentSessions } from "@/monitors/hooks";
import { agentsMonitor } from "@/monitors/instances";
import { writeLocalModel } from "@/monitors/agents";
import type { ModelChoice, SessionRow } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import { useSession } from "@/contexts/SessionContext";
import { SessionRow } from "@/components/SessionRow";
import WorkspaceExplorer from "@/components/workspace/WorkspaceExplorer";
import { useJobsApi, type NamedWorkspace, type NamedWorkspaceDetail, type Task } from "@/gateway/jobsApi";

// -- File tabs we show in the Info view ----------------------------------------

const FILE_TABS = [
  { key: "SOUL.md", label: "Soul" },
  { key: "IDENTITY.md", label: "Identity" },
  { key: "USER.md", label: "User" },
  { key: "AGENTS.md", label: "Agents", conditional: true },
] as const;

// -- Top-level tabs ------------------------------------------------------------

const AGENT_TABS = ["Info", "Workspace", "Files", "Chats", "Tasks"] as const;
type AgentTab = (typeof AGENT_TABS)[number];

// -- Colour palette (matches Agents list page) ---------------------------------

const CARD_COLORS = [
  "bg-sky-100",
  "bg-teal-100",
  "bg-purple-100",
  "bg-amber-100",
  "bg-rose-100",
  "bg-emerald-100",
  "bg-indigo-100",
  "bg-orange-100",
];

function cardColor(index: number): string {
  return CARD_COLORS[index % CARD_COLORS.length];
}

function displayName(agent: { id: string; name?: string }): string {
  return agent.name || agent.id;
}

// -- Task status colours -------------------------------------------------------

const TASK_STATUS_DOT: Record<Task["status"], string> = {
  pending: "bg-muted-foreground",
  planning: "bg-violet-500",
  approved: "bg-blue-500",
  claimed: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
};

// ---------------------------------------------------------------------------

export default function AgentDetail() {
  const { name: agentId } = useParams<{ name: string }>();
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const agents = useAgentList();
  const agentIndex = agents.findIndex((a) => a.id === agentId);
  const agent = agentIndex >= 0 ? agents[agentIndex] : null;
  const { files, loading, error, refetch } = useAgentFiles(agentId);
  const { models } = useModelList();
  const sessionsState = useAgentSessions(agentId);
  const api = useJobsApi();

  // Resolve the agent's named workspaces:
  //   kind="agent"  → agent working directory (Workspace tab)
  //   kind="files"  → agent config directory (Files tab)
  const [agentWorkspace, setAgentWorkspace] = useState<NamedWorkspaceDetail | null>(null);
  const [filesWorkspace, setFilesWorkspace] = useState<NamedWorkspaceDetail | null>(null);
  useEffect(() => {
    if (!agentId) return;
    let cancelled = false;
    api.listNamedWorkspaces().then((workspaces) => {
      if (cancelled) return;
      const matching = workspaces.filter((w) => w.agentId === agentId);
      for (const ws of matching) {
        const kind = ws.kind || "workspace";
        if (kind === "agent" || kind === "workspace") {
          api.getNamedWorkspace(ws.id).then((detail) => {
            if (!cancelled) setAgentWorkspace(detail);
          }).catch(() => {});
        } else if (kind === "files") {
          api.getNamedWorkspace(ws.id).then((detail) => {
            if (!cancelled) setFilesWorkspace(detail);
          }).catch(() => {});
        }
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [agentId, api]);

  const [topTab, setTopTab] = useState<AgentTab>("Info");
  const [activeFileTab, setActiveFileTab] = useState<string>(FILE_TABS[0].key);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [optimisticModel, setOptimisticModel] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameSaving, setNameSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const activeFile = files.find((f) => f.name === activeFileTab);

  const handleEdit = () => {
    setDraft(activeFile?.content ?? "");
    setEditing(true);
    setSaveError(null);
  };

  const handleCancel = useCallback(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, []);

  const handleSave = async () => {
    if (!agentId) return;
    setSaving(true);
    setSaveError(null);
    try {
      await saveAgentFile(gw, agentId, activeFileTab, draft);
      setEditing(false);
      refetch();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleFileTabChange = (tab: string) => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
    setActiveFileTab(tab);
  };

  const name = agent ? displayName(agent) : agentId ?? "Unknown";

  const handleNameEdit = () => {
    setNameDraft(name);
    setEditingName(true);
  };

  const handleNameSave = async (newName: string) => {
    const trimmed = newName.trim();
    if (!agentId || !trimmed || trimmed === name) {
      setEditingName(false);
      return;
    }
    setNameSaving(true);
    try {
      await updateAgent(gw, agentId, { name: trimmed });
    } catch {
      // Silently fail
    } finally {
      setNameSaving(false);
      setEditingName(false);
    }
  };

  const handleModelChange = async (modelId: string) => {
    if (!agentId) return;
    setModelPickerOpen(false);
    setOptimisticModel(modelId);
    setModelSaving(true);
    try {
      await updateAgent(gw, agentId, { model: modelId });
      writeLocalModel(agentId, modelId);
      toast.success(`Model changed to ${modelId}`);
    } catch (err) {
      setOptimisticModel(null);
      toast.error(`Failed to change model: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const effectiveModel = optimisticModel ?? agent?.model;

  // -- Loading state --------------------------------------------------------

  if (loading && files.length === 0 && !agent) {
    return (
      <PageShell>
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-12 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading agent...
        </div>
      </PageShell>
    );
  }

  const emoji = agent?.identity?.emoji;
  const avatarUrl = agent?.identity?.avatarUrl;
  const color = cardColor(agentIndex >= 0 ? agentIndex : 0);

  return (
    <PageShell>
      <div className="space-y-6">
      {/* Agent header */}
      <div className="flex items-center gap-5">
        <AvatarEditable
          agentId={agentId!}
          avatarUrl={avatarUrl}
          emoji={emoji}
          fallback={name[0]?.toUpperCase() ?? "?"}
          color={color}
          gw={gw}
        />
        <div className="flex-1 min-w-0">
          <EditableName
            name={name}
            editing={editingName}
            draft={nameDraft}
            saving={nameSaving}
            onDraftChange={setNameDraft}
            onEdit={handleNameEdit}
            onSave={handleNameSave}
            onCancel={() => setEditingName(false)}
          />
          {agent?.isDefault && (
            <p className="text-xs text-muted-foreground mt-0.5">Default agent</p>
          )}
          {agent?.profile && (
            <>
              <p className="text-sm text-muted-foreground mt-1">{agent.profile.strengths}</p>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {agent.profile.capabilities.map((cap) => (
                  <span key={cap} className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">{cap}</span>
                ))}
              </div>
            </>
          )}
          {/* <ModelLabel
            models={models}
            currentModel={effectiveModel}
            saving={modelSaving}
            onEdit={() => setModelPickerOpen(true)}
          /> */}
        </div>
      </div>

      {/* Top-level tab bar (underline style) */}
      <div className="sticky top-0 z-10 flex items-center gap-6 border-b border-border bg-background">
        {AGENT_TABS.map((tab) => (
          <button
            key={tab}
            onClick={() => setTopTab(tab)}
            className={`pb-3 text-sm font-medium border-b-2 transition-colors ${
              topTab === tab
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {topTab === "Tasks" && (
        <TasksTab agentId={agentId} api={api} />
      )}

      {topTab === "Chats" && (
        <ChatsTab {...sessionsState} />
      )}

      {topTab === "Files" && (
        filesWorkspace ? (
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <WorkspaceExplorer
              namedWorkspaceId={filesWorkspace.workspace.id}
              mounts={filesWorkspace.mounts}
              protectedPaths={filesWorkspace.protectedPaths}
              workspaceName={filesWorkspace.workspace.name}
              mode="full"
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground py-12 text-center">
            <FolderOpen className="w-8 h-8 text-muted-foreground/40" />
            No files workspace found for this agent.
          </div>
        )
      )}

      {topTab === "Workspace" && (
        agentWorkspace ? (
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <WorkspaceExplorer
              namedWorkspaceId={agentWorkspace.workspace.id}
              mounts={agentWorkspace.mounts}
              protectedPaths={agentWorkspace.protectedPaths}
              workspaceName={agentWorkspace.workspace.name}
              mode="full"
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground py-12 text-center">
            <FolderOpen className="w-8 h-8 text-muted-foreground/40" />
            No workspace found for this agent.
          </div>
        )
      )}

      {topTab === "Info" && (
        <InfoTab
          files={files}
          loading={loading}
          error={error}
          activeFileTab={activeFileTab}
          onFileTabChange={handleFileTabChange}
          onEdit={handleEdit}
          activeFile={activeFile}
        />
      )}

      {/* Model picker modal -- disabled
      {modelPickerOpen && (
        <ModelPickerModal
          models={models}
          currentModel={effectiveModel}
          onSelect={handleModelChange}
          onClose={() => setModelPickerOpen(false)}
        />
      )} */}

      {/* Full-viewport editor modal */}
      {editing && (
        <FullscreenMdEditor
          fileName={activeFileTab}
          value={draft}
          onChange={setDraft}
          onSave={handleSave}
          onCancel={handleCancel}
          saving={saving}
          saveError={saveError}
        />
      )}
      </div>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Tasks tab (real data from agent.tasks endpoint)
// ---------------------------------------------------------------------------

const PAGE_SIZE = 20;

function taskTimeAgo(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function TasksTab({ agentId, api }: { agentId: string | undefined; api: ReturnType<typeof useJobsApi> }) {
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!agentId) {
      setTasks([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.getAgentTasks(agentId, page * PAGE_SIZE, PAGE_SIZE).then(
      (result) => {
        if (cancelled) return;
        setTasks(result.tasks);
        setTotal(result.total);
        setLoading(false);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [agentId, api, page]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  if (loading && tasks.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-12 justify-center">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading tasks...
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-sm text-destructive bg-destructive/10 rounded-lg px-4 py-2">{error}</div>
    );
  }

  if (total === 0) {
    return (
      <div className="text-sm text-muted-foreground py-12 text-center">
        No tasks assigned to this agent.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="bg-card rounded-xl border border-border divide-y divide-border">
        {tasks.map((task) => (
          <div
            key={task.id}
            className="flex items-center gap-4 px-5 py-4 cursor-pointer hover:bg-muted/50 transition-colors"
            onClick={() => navigate(`/jobs/${task.jobId}`)}
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${TASK_STATUS_DOT[task.status]}`} />
            <div className="flex-1 min-w-0">
              <span className="text-sm font-medium text-card-foreground truncate">{task.title}</span>
              <span className="text-xs text-muted-foreground/60 capitalize ml-2">{task.status}</span>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
              <Clock className="w-3 h-3" />
              {taskTimeAgo(task.completedAt ?? task.claimedAt ?? task.createdAt)}
            </div>
          </div>
        ))}
      </div>

      {pageCount > 1 && (
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => setPage(page - 1)}
            disabled={page === 0}
            className="p-1.5 rounded text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-xs text-muted-foreground tabular-nums">
            {page + 1} / {pageCount}
          </span>
          <button
            type="button"
            onClick={() => setPage(page + 1)}
            disabled={page >= pageCount - 1}
            className="p-1.5 rounded text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chats tab (sessions, Activity-page card style)
// ---------------------------------------------------------------------------


function ChatsTab({
  sessions,
  totalCount,
  loading,
  error,
  page,
  pageCount,
  setPage,
}: {
  sessions: SessionRow[];
  totalCount: number;
  loading: boolean;
  error: string | null;
  page: number;
  pageCount: number;
  setPage: (p: number) => void;
}) {
  const navigate = useNavigate();
  const { continueSession } = useSession();

  const handleOpenSession = (key: string) => {
    void continueSession(key).then(() => {
      navigate("/");
    });
  };

  if (loading && sessions.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-12 justify-center">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading chats...
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-sm text-destructive bg-destructive/10 rounded-lg px-4 py-2">{error}</div>
    );
  }

  if (totalCount === 0) {
    return (
      <div className="text-sm text-muted-foreground py-12 text-center">
        No chats yet.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="bg-card rounded-xl border border-border divide-y divide-border">
        {sessions.map((s) => (
          <SessionRow
            key={s.key}
            session={s}
            onClick={() => handleOpenSession(s.key)}
          />
        ))}
      </div>

      {/* Pagination */}
      {pageCount > 1 && (
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => setPage(page - 1)}
            disabled={page === 0}
            className="p-1.5 rounded text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-xs text-muted-foreground tabular-nums">
            {page + 1} / {pageCount}
          </span>
          <button
            type="button"
            onClick={() => setPage(page + 1)}
            disabled={page >= pageCount - 1}
            className="p-1.5 rounded text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Info tab (file tabs + editor)
// ---------------------------------------------------------------------------

function InfoTab({
  files,
  loading,
  error,
  activeFileTab,
  onFileTabChange,
  onEdit,
  activeFile,
}: {
  files: { name: string; missing: boolean; content?: string }[];
  loading: boolean;
  error: string | null;
  activeFileTab: string;
  onFileTabChange: (tab: string) => void;
  onEdit: () => void;
  activeFile: { name: string; missing: boolean; content?: string } | undefined;
}) {
  // Hide conditional tabs (e.g. AGENTS.md) when their file is missing
  const visibleTabs = FILE_TABS.filter((tab) => {
    if (!("conditional" in tab) || !tab.conditional) return true;
    const f = files.find((f) => f.name === tab.key);
    return f && !f.missing;
  });

  return (
    <div className="space-y-4">
      {/* Error banner */}
      {error && (
        <div className="text-sm text-destructive bg-destructive/10 rounded-lg px-4 py-2">
          {error}
        </div>
      )}

      <Tabs value={activeFileTab} onValueChange={onFileTabChange}>
        <div className="flex items-center justify-between">
          <TabsList>
            {visibleTabs.map((tab) => (
              <TabsTrigger key={tab.key} value={tab.key}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          <button
            onClick={onEdit}
            disabled={!activeFile || activeFile.missing}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
          >
            <Pencil className="w-4 h-4" /> Edit
          </button>
        </div>

        {visibleTabs.map((tab) => (
          <TabsContent key={tab.key} value={tab.key}>
            <FilePane
              file={files.find((f) => f.name === tab.key)}
              loading={loading}
            />
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editable avatar (hover to change)
// ---------------------------------------------------------------------------

function AvatarEditable({
  agentId,
  avatarUrl,
  emoji,
  fallback,
  color,
  gw,
}: {
  agentId: string;
  avatarUrl?: string;
  emoji?: string;
  fallback: string;
  color: string;
  gw: any;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const handleFile = useCallback(async (file: File) => {
    if (!file.type.startsWith("image/") || !gw) return;
    setUploading(true);
    try {
      // Convert to webp via canvas
      const bitmap = await createImageBitmap(file);
      const size = Math.min(bitmap.width, bitmap.height, 512);
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext("2d")!;
      const sx = (bitmap.width - size) / 2;
      const sy = (bitmap.height - size) / 2;
      ctx.drawImage(bitmap, sx, sy, size, size, 0, 0, size, size);
      const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.85 });
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });

      const res = await gw.request("agent.avatar.upload", { agentId, dataUrl });
      if (res.ok) {
        toast.success("Avatar updated. Refresh may be needed.");
        await agentsMonitor.refresh();
      } else {
        toast.error("Failed to upload avatar.");
      }
    } catch {
      toast.error("Failed to process image.");
    } finally {
      setUploading(false);
    }
  }, [agentId, gw]);

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = "";
        }}
      />
      <div
        className="relative group cursor-pointer shrink-0"
        onClick={() => inputRef.current?.click()}
      >
        {avatarUrl ? (
          <img src={avatarUrl} alt="Avatar" className="w-16 h-16 rounded-2xl object-cover" />
        ) : (
          <div className={`w-16 h-16 rounded-2xl ${color} flex items-center justify-center text-2xl font-bold text-foreground/60`}>
            {emoji || fallback}
          </div>
        )}
        <div className="absolute inset-0 rounded-2xl bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
          {uploading ? (
            <Loader2 className="w-5 h-5 text-white animate-spin" />
          ) : (
            <Camera className="w-5 h-5 text-white" />
          )}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Editable agent name
// ---------------------------------------------------------------------------

function EditableName({
  name,
  editing,
  draft,
  saving,
  onDraftChange,
  onEdit,
  onSave,
  onCancel,
}: {
  name: string;
  editing: boolean;
  draft: string;
  saving: boolean;
  onDraftChange: (v: string) => void;
  onEdit: () => void;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      const t = setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 30);
      return () => clearTimeout(t);
    }
  }, [editing]);

  if (editing) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSave(draft);
            if (e.key === "Escape") onCancel();
          }}
          onBlur={() => onSave(draft)}
          disabled={saving}
          className="text-2xl font-bold text-foreground bg-transparent border-b-2 border-primary outline-none capitalize w-full min-w-0"
        />
        {saving && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground shrink-0" />}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 group">
      <h1 className="text-2xl font-bold text-foreground capitalize truncate">{name}</h1>
      <button
        type="button"
        onClick={onEdit}
        className="text-muted-foreground/0 group-hover:text-muted-foreground/40 hover:!text-foreground transition-colors"
        title="Rename agent"
      >
        <Pencil className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Model label (inline display + edit pencil)
// ---------------------------------------------------------------------------

function ModelLabel({
  models,
  currentModel,
  saving,
  onEdit,
}: {
  models: ModelChoice[];
  currentModel?: string;
  saving: boolean;
  onEdit: () => void;
}) {
  const current = models.find(
    (m) => currentModel === `${m.provider}/${m.id}` || currentModel === m.id,
  );
  const label = current?.name ?? currentModel;

  if (!label && models.length === 0) return null;

  return (
    <div className="flex items-center gap-1.5 mt-1">
      {saving ? (
        <Loader2 className="w-3 h-3 animate-spin text-muted-foreground" />
      ) : null}
      <span className="text-xs text-muted-foreground/60 font-mono truncate max-w-[240px]">
        {label || "No model set"}
      </span>
      <button
        type="button"
        onClick={onEdit}
        disabled={saving}
        className="text-muted-foreground/40 hover:text-foreground transition-colors disabled:opacity-50"
        title="Change model"
      >
        <Pencil className="w-3 h-3" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Full-screen model picker modal
// ---------------------------------------------------------------------------

const ALL_PROVIDERS_TAB = "__all__";

function ModelPickerModal({
  models,
  currentModel,
  onSelect,
  onClose,
}: {
  models: ModelChoice[];
  currentModel?: string;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [activeProvider, setActiveProvider] = useState(ALL_PROVIDERS_TAB);
  const searchRef = useRef<HTMLInputElement>(null);

  // Auto-focus search
  useEffect(() => {
    const t = setTimeout(() => searchRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, []);

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = ""; };
  }, []);

  // Escape to close
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  // Providers list
  const providers = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) set.add(m.provider);
    return [...set].sort();
  }, [models]);

  // Filtered models
  const filtered = useMemo(() => {
    let list = models;
    if (activeProvider !== ALL_PROVIDERS_TAB) {
      list = list.filter((m) => m.provider === activeProvider);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q),
      );
    }
    return list;
  }, [models, activeProvider, search]);

  // Group filtered models by provider for display
  const grouped = useMemo(() => {
    const map = new Map<string, ModelChoice[]>();
    for (const m of filtered) {
      const group = map.get(m.provider) ?? [];
      group.push(m);
      map.set(m.provider, group);
    }
    return map;
  }, [filtered]);

  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150">
      {/* Header */}
      <div className="shrink-0 h-12 border-b border-border bg-card flex items-center gap-3 px-4">
        <span className="text-sm font-semibold text-foreground">Select Model</span>
        <div className="flex-1" />
        <button
          onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-md hover:bg-muted transition-colors"
        >
          <X className="w-3.5 h-3.5" /> Close
        </button>
      </div>

      {/* Search + provider filter */}
      <div className="shrink-0 border-b border-border bg-card/50 px-4 py-3">
        <div className="flex items-center gap-3 max-w-md">
          {/* Search input */}
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models..."
              className="w-full bg-muted rounded-lg pl-9 pr-4 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {/* Provider dropdown */}
          <select
            value={activeProvider}
            onChange={(e) => setActiveProvider(e.target.value)}
            className="bg-muted text-sm text-foreground rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-ring border-none cursor-pointer"
          >
            <option value={ALL_PROVIDERS_TAB}>All providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Model list */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-2xl mx-auto px-4 py-6 space-y-6">
          {filtered.length === 0 ? (
            <div className="text-sm text-muted-foreground text-center py-12">
              No models match your search.
            </div>
          ) : (
            [...grouped.entries()].map(([provider, providerModels]) => (
              <div key={provider}>
                <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold mb-2 px-1">
                  {provider}
                </h3>
                <div className="space-y-1">
                  {providerModels.map((m) => {
                    const qualifiedId = `${m.provider}/${m.id}`;
                    const selected =
                      currentModel === qualifiedId ||
                      currentModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => onSelect(qualifiedId)}
                        className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left transition-colors ${
                          selected
                            ? "bg-primary/10 border border-primary/20"
                            : "hover:bg-muted border border-transparent"
                        }`}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground truncate">
                              {m.name}
                            </span>
                            {m.reasoning && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400">
                                <Brain className="w-2.5 h-2.5" />
                                reasoning
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 mt-0.5">
                            <span className="text-xs text-muted-foreground font-mono truncate">
                              {m.id}
                            </span>
                            {m.contextWindow && (
                              <span className="text-[11px] text-muted-foreground/60">
                                {Math.round(m.contextWindow / 1000)}k ctx
                              </span>
                            )}
                            <a
                              href={`https://openrouter.ai/models/${encodeURIComponent(m.id)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="text-[11px] text-muted-foreground/40 hover:text-primary transition-colors"
                            >
                              openrouter
                            </a>
                          </div>
                        </div>
                        {selected && (
                          <Check className="w-4 h-4 text-primary shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// File content pane (read-only)
// ---------------------------------------------------------------------------

function FilePane({
  file,
  loading,
}: {
  file: { name: string; missing: boolean; content?: string } | undefined;
  loading: boolean;
}) {
  if (loading && !file) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-12 justify-center">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading...
      </div>
    );
  }

  if (!file || file.missing) {
    return (
      <div className="text-sm text-muted-foreground py-12 text-center">
        This file does not exist yet in the agent's workspace.
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-xl overflow-hidden">
      <div className="p-6">
        <div className="prose prose-base dark:prose-invert max-w-none min-h-[200px] prose-headings:text-foreground prose-strong:text-foreground prose-table:text-sm">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{file.content ?? ""}</ReactMarkdown>
        </div>
      </div>
    </div>
  );
}
