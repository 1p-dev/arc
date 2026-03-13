import { useParams, useNavigate } from "react-router-dom";
import { Pencil, X, Loader2, Check, ChevronLeft, ChevronRight, ChevronDown, Clock, FolderOpen, FolderPlus, Camera, Upload, Plus, Search, Shield, Save, Trash2, AlertTriangle, PanelLeft, PanelLeftClose } from "lucide-react";
import { useContext, useState, useCallback, useEffect, useMemo, useRef } from "react";
import PageShell from "@/components/PageShell";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast } from "sonner";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { AvatarUpload } from "@/components/AvatarUpload";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { useAgentsMonitor, useAgentFiles, saveAgentFile, useModelList, useConnectedModels, updateAgent, useAgentSessions, useSkillList, useSecurityGroups, useAgentSecurityGroup, setAgentSecurityGroup, createSecurityGroup, deleteAgent } from "@/monitors/hooks";
import type { SkillEntry } from "@/monitors/skills";
import { agentsMonitor } from "@/monitors/instances";
import { writeLocalModel } from "@/monitors/agents";
import type { AgentProfile } from "@/monitors/agents";
import type { ModelChoice, SessionRow } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import { useSession } from "@/contexts/SessionContext";
import { SessionRow, sessionTitle, formatAge } from "@/components/SessionRow";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { useJobsApi, type NamedWorkspace, type NamedWorkspaceDetail, type Task } from "@/gateway/jobsApi";
import { useDevMode } from "@/contexts/DevModeContext";
import { PromptTab } from "@/components/PromptTab";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import type { SessionMessage } from "@/contexts/SessionContext";
import { useSearch } from "@/gateway/jobsApi";

// -- File tabs we show in the Info view ----------------------------------------

const FILE_TABS = [
  { key: "SOUL.md", label: "Soul" },
  { key: "IDENTITY.md", label: "Identity" },
  { key: "USER.md", label: "User" },
  { key: "AGENTS.md", label: "Agents", conditional: true },
] as const;

// -- Top-level tabs ------------------------------------------------------------

const BASE_TABS = ["Info", "Skills", "Workspace", "Chats", "Tasks", "Prompt", "Advanced"] as const;
const DEV_TABS = [] as const;
type AgentTab = (typeof BASE_TABS)[number] | (typeof DEV_TABS)[number];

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
  const { data: agentsState } = useAgentsMonitor();
  const agents = agentsState?.agents ?? [];
  const agentIndex = agents.findIndex((a) => a.id === agentId);
  const agent = agentIndex >= 0 ? agents[agentIndex] : null;
  const { files, loading, error, refetch } = useAgentFiles(agentId);
  const { models } = useModelList();
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels();
  const sessionsState = useAgentSessions(agentId);
  const allSkills = useSkillList();
  const api = useJobsApi();
  const { devMode } = useDevMode();
  const agentTabs = useMemo<AgentTab[]>(
    () => devMode ? [...BASE_TABS, ...DEV_TABS] : [...BASE_TABS],
    [devMode],
  );

  // Resolve the agent's named workspaces:
  //   kind="agent"  → agent working directory (Workspace tab)
  //   kind="files"  → agent config directory (Files tab)
  const [agentWorkspace, setAgentWorkspace] = useState<NamedWorkspaceDetail | null>(null);
  const agentExplorerRef = useRef<WorkspaceExplorerHandle>(null);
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

  // Security groups
  const { groups: securityGroups, refetch: refetchGroups } = useSecurityGroups();
  const { group: agentGroup, refetch: refetchAgentGroup } = useAgentSecurityGroup(agentId);
  const [secGroupSaving, setSecGroupSaving] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [pendingGroupSwitch, setPendingGroupSwitch] = useState<{ groupId: string; groupName: string } | null>(null);

  // Delete agent
  const [deleteStep, setDeleteStep] = useState<0 | 1 | 2>(0); // 0=none, 1=first warning, 2=final confirm
  const [deleteMovingFiles, setDeleteMovingFiles] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const handleSecurityGroupChange = (groupId: string) => {
    if (!agentId || secGroupSaving) return;
    // Switching to "None" -- no warning needed
    if (!groupId) {
      doGroupSwitch(groupId);
      return;
    }
    // Same group -- no-op
    if (agentGroup?.id === groupId) return;
    // Switching to a different existing group -- warn about credential change
    const target = securityGroups.find((g) => g.id === groupId);
    if (target && agentGroup) {
      setPendingGroupSwitch({ groupId, groupName: target.name });
    } else {
      doGroupSwitch(groupId);
    }
  };

  const doGroupSwitch = async (groupId: string) => {
    if (!agentId) return;
    setSecGroupSaving(true);
    setPendingGroupSwitch(null);
    try {
      await setAgentSecurityGroup(gw, agentId, groupId || null);
      refetchAgentGroup();
      refetchGroups();
      toast.success("Security group updated");
    } catch (err) {
      toast.error(`Failed to update security group: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSecGroupSaving(false);
    }
  };

  const handleCreateGroup = async () => {
    const trimmed = newGroupName.trim();
    if (!trimmed || creatingGroup) return;
    setCreatingGroup(true);
    try {
      // Copy credentials from current group so nothing is lost
      const group = await createSecurityGroup(gw, trimmed, agentGroup?.id);
      setNewGroupName("");
      refetchGroups();
      // Auto-assign to the newly created group
      if (agentId) {
        await setAgentSecurityGroup(gw, agentId, group.id);
        refetchAgentGroup();
        refetchGroups();
      }
      toast.success(`Created group "${trimmed}" with credentials copied from "${agentGroup?.name ?? "default"}"`);
    } catch (err) {
      toast.error(`Failed to create group: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreatingGroup(false);
    }
  };

  const handleDeleteAgent = async () => {
    if (!agentId || deleting) return;
    setDeleting(true);
    try {
      await deleteAgent(gw, agentId, deleteMovingFiles);
      toast.success(`Agent "${name}" has been deleted.`);
      navigate("/agents");
    } catch (err) {
      toast.error(`Failed to delete agent: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
      setDeleteStep(0);
    }
  };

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
      // Use config.patch with object form to avoid legacy migration
      // creating a "models" (plural) catalog entry from a string value
      const configRes = await gw.request("config.get", {});
      if (!configRes.ok) throw new Error("Failed to read config");
      const baseHash = (configRes.payload as { hash?: string }).hash;
      const patch = { agents: { list: [{ id: agentId, model: { primary: modelId } }] } };
      const patchParams: Record<string, unknown> = { raw: JSON.stringify(patch) };
      if (baseHash) patchParams.baseHash = baseHash;
      const patchRes = await gw.request("config.patch", patchParams);
      if (!patchRes.ok) throw new Error((patchRes.error as { message?: string })?.message ?? "Patch failed");
      writeLocalModel(agentId, modelId);
      await agentsMonitor.refresh();
      toast.success(`Model changed to ${modelId}`);
    } catch (err) {
      setOptimisticModel(null);
      toast.error(`Failed to change model: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const handleModelClear = async () => {
    if (!agentId) return;
    setModelPickerOpen(false);
    setOptimisticModel("");
    setModelSaving(true);
    try {
      // agents.update doesn't support clearing model (requires non-empty string),
      // so we use config.patch to set model: null on the agent entry directly.
      const configRes = await gw.request("config.get", {});
      if (!configRes.ok) throw new Error("Failed to read config");
      const baseHash = (configRes.payload as { hash?: string }).hash;
      const patch = { agents: { list: [{ id: agentId, model: null }] } };
      const patchParams: Record<string, unknown> = { raw: JSON.stringify(patch) };
      if (baseHash) patchParams.baseHash = baseHash;
      const patchRes = await gw.request("config.patch", patchParams);
      if (!patchRes.ok) throw new Error((patchRes.error as { message?: string })?.message ?? "Patch failed");
      writeLocalModel(agentId, "");
      toast.success("Model cleared (using default)");
    } catch (err) {
      setOptimisticModel(null);
      toast.error(`Failed to clear model: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const effectiveModel = (optimisticModel ?? agent?.model) || undefined;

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

  // Shared: agent header + tab bar used in both render paths
  const agentHeaderJSX = (
    <>
      <div className="flex gap-5">
        <AvatarEditable
          agentId={agentId!}
          avatarUrl={avatarUrl}
          emoji={emoji}
          fallback={name[0]?.toUpperCase() ?? "?"}
          color={color}
          gw={gw}
          size="lg"
        />
        <div className="flex-1 min-w-0 space-y-2.5">
          <div className="flex items-center gap-2.5">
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
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-primary/10 text-primary shrink-0">Default agent</span>
            )}
          </div>
          {agent?.profile?.strengths && (
            <p className="text-sm text-muted-foreground leading-relaxed">{agent.profile.strengths}</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <ModelLabel
              models={models}
              currentModel={effectiveModel}
              saving={modelSaving}
              onEdit={() => setModelPickerOpen(true)}
              onClear={effectiveModel ? handleModelClear : undefined}
            />
            <SecurityGroupLabel
              groups={securityGroups}
              currentGroup={agentGroup}
              saving={secGroupSaving}
              onChange={handleSecurityGroupChange}
              newGroupName={newGroupName}
              onNewGroupNameChange={setNewGroupName}
              onCreateGroup={handleCreateGroup}
              creatingGroup={creatingGroup}
            />
          </div>
        </div>
      </div>
    </>
  );

  const tabBarJSX = (sticky: boolean) => (
    <div className={`${sticky ? "sticky top-0 z-10 " : ""}flex items-center gap-6 border-b border-border bg-background`}>
      {agentTabs.map((tab) => (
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
  );

  // Full-height chat layout for Chats tab
  if (topTab === "Chats" && agentId) {
    return (
      <div className="flex h-full min-w-0 flex-col overflow-hidden" style={{ scrollbarGutter: "stable" }}>
        <div className="shrink-0 pt-6 px-6 space-y-6 max-w-5xl mx-auto w-full">
          {agentHeaderJSX}
          {tabBarJSX(false)}
        </div>
        <div className="flex-1 min-h-0 min-w-0 overflow-hidden max-w-5xl mx-auto w-full px-6">
          <AgentChatsPage agentId={agentId} agentName={name} />
        </div>
        {modelPickerOpen && (
          <ModelPickerModal
            models={connectedModels}
            connectedProviders={connectedProviders}
            currentModel={effectiveModel}
            onSelect={handleModelChange}
            onClear={effectiveModel ? handleModelClear : undefined}
            onClose={() => setModelPickerOpen(false)}
          />
        )}
        {pendingGroupSwitch && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setPendingGroupSwitch(null)}>
            <div className="bg-card border border-border rounded-xl p-6 max-w-md mx-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-sm font-semibold mb-3">Change security group?</h3>
              <p className="text-sm text-muted-foreground mb-2">
                This agent will switch from <span className="font-medium text-foreground">{agentGroup?.name}</span> to <span className="font-medium text-foreground">{pendingGroupSwitch.groupName}</span>.
              </p>
              <p className="text-sm text-muted-foreground mb-4">
                The agent's <code className="text-xs bg-muted px-1 py-0.5 rounded">CREDENTIALS.md</code> will change to the credentials shared by the <span className="font-medium text-foreground">{pendingGroupSwitch.groupName}</span> group. Any credentials unique to the current group will remain there.
              </p>
              <p className="text-xs text-muted-foreground/70 mb-4">
                If you need to migrate credentials, ask your agent to copy them to the new group first, or create a new group instead (which copies credentials automatically).
              </p>
              <div className="flex items-center justify-end gap-2">
                <button type="button" onClick={() => setPendingGroupSwitch(null)} className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-muted transition-colors">Cancel</button>
                <button type="button" onClick={() => doGroupSwitch(pendingGroupSwitch.groupId)} className="px-3 py-1.5 text-sm rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors">Continue</button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <PageShell>
      <div className="space-y-6">
      {agentHeaderJSX}
      {tabBarJSX(true)}

      {/* Tab content */}
      {topTab === "Tasks" && (
        <TasksTab agentId={agentId} api={api} />
      )}

      {topTab === "Workspace" && (
        agentWorkspace ? (
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <WorkspaceExplorer
              ref={agentExplorerRef}
              namedWorkspaceId={agentWorkspace.workspace.id}
              mounts={agentWorkspace.mounts}
              protectedPaths={agentWorkspace.protectedPaths}
              protectedExact={agentWorkspace.protectedExact}
              workspaceName={agentWorkspace.workspace.name}
              mode="full"
              hideToolbar
              headerActions={
                <>
                  <button
                    type="button"
                    onClick={() => agentExplorerRef.current?.triggerUpload()}
                    className="hidden md:inline-flex items-center justify-end gap-1 w-20 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Upload
                  </button>
                  <button
                    type="button"
                    onClick={() => agentExplorerRef.current?.triggerCreateFolder()}
                    className="hidden md:inline-flex items-center justify-end gap-1 w-28 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    New Folder
                  </button>
                  <span className="w-8 flex-shrink-0" />
                </>
              }
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground py-12 text-center">
            <FolderOpen className="w-8 h-8 text-muted-foreground/40" />
            No workspace found for this agent.
          </div>
        )
      )}

      {topTab === "Skills" && (
        <SkillsTab agentId={agentId!} agentProfile={agent?.profile} isDefault={agent?.isDefault ?? false} skills={allSkills} />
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

      {topTab === "Prompt" && agentId && (
        <PromptTab
          agentId={agentId}
          profile={agent?.profile}
          globalToolsConfig={agentsState?.globalToolsConfig}
          agents={(agentsState?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))}
        />
      )}

      {modelPickerOpen && (
        <ModelPickerModal
          models={connectedModels}
          connectedProviders={connectedProviders}
          currentModel={effectiveModel}
          onSelect={handleModelChange}
          onClear={effectiveModel ? handleModelClear : undefined}
          onClose={() => setModelPickerOpen(false)}
        />
      )}

      {pendingGroupSwitch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setPendingGroupSwitch(null)}>
          <div className="bg-card border border-border rounded-xl p-6 max-w-md mx-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold mb-3">Change security group?</h3>
            <p className="text-sm text-muted-foreground mb-2">
              This agent will switch from <span className="font-medium text-foreground">{agentGroup?.name}</span> to <span className="font-medium text-foreground">{pendingGroupSwitch.groupName}</span>.
            </p>
            <p className="text-sm text-muted-foreground mb-4">
              The agent's <code className="text-xs bg-muted px-1 py-0.5 rounded">CREDENTIALS.md</code> will change to the credentials shared by the <span className="font-medium text-foreground">{pendingGroupSwitch.groupName}</span> group. Any credentials unique to the current group will remain there.
            </p>
            <p className="text-xs text-muted-foreground/70 mb-4">
              If you need to migrate credentials, ask your agent to copy them to the new group first, or create a new group instead (which copies credentials automatically).
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingGroupSwitch(null)}
                className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => doGroupSwitch(pendingGroupSwitch.groupId)}
                className="px-3 py-1.5 text-sm rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {topTab === "Advanced" && (
        <div className="space-y-6">
          {/* Danger zone -- only for non-default agents */}
          {agent && !agent.isDefault ? (
            <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-5">
              <div className="flex items-center gap-2 mb-2">
                <AlertTriangle className="w-4 h-4 text-destructive" />
                <h3 className="text-sm font-semibold text-destructive">Danger Zone</h3>
              </div>
              <p className="text-sm text-muted-foreground mb-4">
                Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
              </p>
              <button
                type="button"
                onClick={() => setDeleteStep(1)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete this agent
              </button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground py-12 text-center">
              The default agent cannot be deleted.
            </p>
          )}
        </div>
      )}

      {/* Delete confirmation modal -- step 1 */}
      {deleteStep === 1 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setDeleteStep(0)}>
          <div className="bg-card border border-border rounded-xl p-6 max-w-md mx-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle className="w-5 h-5 text-destructive" />
              <h3 className="text-sm font-semibold">Delete agent "{name}"?</h3>
            </div>
            <p className="text-sm text-muted-foreground mb-3">
              This will permanently remove the agent and all associated data:
            </p>
            <ul className="text-sm text-muted-foreground mb-4 space-y-1 ml-4 list-disc">
              <li>Agent workspace and all files</li>
              <li>Session transcripts and chat history</li>
              <li>Fold project index (if attached)</li>
              <li>Connected cloud storage (Google Drive, etc.)</li>
              <li>Security group assignment</li>
            </ul>
            <p className="text-xs text-amber-600 dark:text-amber-400 mb-3">
              The gateway will restart after deletion. The page will reload automatically.
            </p>
            <label className="flex items-center gap-2 text-sm mb-4 cursor-pointer">
              <input
                type="checkbox"
                checked={deleteMovingFiles}
                onChange={(e) => setDeleteMovingFiles(e.target.checked)}
                className="rounded border-border"
              />
              <span className="text-muted-foreground">
                Copy workspace files to default workspace before deleting
              </span>
            </label>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteStep(0)}
                className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => setDeleteStep(2)}
                className="px-3 py-1.5 text-sm rounded-lg bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation modal -- step 2 (final) */}
      {deleteStep === 2 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setDeleteStep(0)}>
          <div className="bg-card border border-destructive/50 rounded-xl p-6 max-w-md mx-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle className="w-5 h-5 text-destructive" />
              <h3 className="text-sm font-semibold text-destructive">This is irreversible</h3>
            </div>
            <p className="text-sm text-muted-foreground mb-2">
              You are about to permanently delete <span className="font-semibold text-foreground">{name}</span> ({agentId}).
            </p>
            <p className="text-sm text-muted-foreground mb-2">
              All data will be lost{deleteMovingFiles ? " (workspace files will be copied to the default workspace first)" : ""}. There is no way to recover this agent after deletion.
            </p>
            <p className="text-xs text-amber-600 dark:text-amber-400 mb-4">
              The gateway will restart after this operation completes.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteStep(0)}
                disabled={deleting}
                className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteAgent}
                disabled={deleting}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors disabled:opacity-50"
              >
                {deleting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Trash2 className="w-3.5 h-3.5" />
                )}
                {deleting ? "Deleting..." : "Yes, permanently delete"}
              </button>
            </div>
          </div>
        </div>
      )}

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
// (ProfileTab removed -- strengths editor is now in SkillsTab)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Skills tab -- shows which skills this agent sees (core vs catalogue)
// ---------------------------------------------------------------------------

/** Map agent role to the audience tag used in skill frontmatter. */
function roleToAudience(role: string | undefined, isDefault: boolean): "main" | "coordinator" | "worker" {
  if (isDefault) return "main";
  if (role === "coordinator" || role === "orchestrator") return "coordinator";
  return "worker";
}

/**
 * Derive whether a skill is relevant to an audience based on its name.
 * This mirrors the `audience` frontmatter field set in plugin/skills/.
 *
 * Rules:
 * - gws-* sub-skills: main + worker
 * - job-worker-*: worker only
 * - job-coordinator: coordinator only (merged into coordinator prompt)
 * - job-triage: main only
 * - plan-update: worker + coordinator
 * - skill-catalogue-coordinator: coordinator only
 * - skill-catalogue-worker: worker only
 * - skill-catalogue (default): main only
 * - Everything else without a specific pattern: all audiences
 */
function skillAudience(name: string): Set<string> {
  if (name.startsWith("gws-")) return new Set(["main", "worker"]);
  if (name.startsWith("job-worker-")) return new Set(["worker"]);
  if (name === "job-triage") return new Set(["main"]);
  if (name === "plan-update") return new Set(["worker", "coordinator"]);
  if (name === "skill-catalogue-coordinator") return new Set(["coordinator"]);
  if (name === "skill-catalogue-worker") return new Set(["worker"]);
  if (name === "skill-catalogue") return new Set(["main"]);
  // Domain skills for workers
  if (["frontend-design", "laws-of-ux", "academic-deep-research", "literature-review",
       "synthesize", "fact-checker", "american-writing-style", "british-writing-style",
       "jina-reader"].includes(name)) {
    return new Set(["worker"]);
  }
  if (["fold-manage", "git-workspace", "search-index"].includes(name)) {
    return new Set(["main", "worker"]);
  }
  return new Set(["main", "coordinator", "worker"]);
}

/**
 * Core skills -- these stay in the system prompt. Everything else is deferred.
 * Must match the skills that have `tier: core` (or no tier) in frontmatter.
 * See plugin/skills/README.md for the full list.
 */
const CORE_SKILL_NAMES = new Set([
  "fold-search",
  "job-triage",
  "search-index",
  "workspace-guide",
  "skill-catalogue",
  "skill-catalogue-coordinator",
  "skill-catalogue-worker",
]);

function isCore(skill: SkillEntry): boolean {
  return CORE_SKILL_NAMES.has(skill.name);
}

function SkillsTab({ agentId, agentProfile, isDefault, skills }: { agentId: string; agentProfile?: AgentProfile; isDefault: boolean; skills: SkillEntry[] }) {
  const gw = useContext(GatewayContext);
  const agentRole = agentProfile?.role;
  const audience = roleToAudience(agentRole, isDefault);

  const relevant = skills.filter((s) => skillAudience(s.name).has(audience));
  const core = relevant.filter(isCore);
  const deferred = relevant.filter((s) => !isCore(s));

  // Strengths (profile) state
  const [strengths, setStrengths] = useState(agentProfile?.strengths ?? "");
  const [strengthsDirty, setStrengthsDirty] = useState(false);
  const [savingStrengths, setSavingStrengths] = useState(false);

  useEffect(() => { if (agentProfile) { setStrengths(agentProfile.strengths); setStrengthsDirty(false); } }, [agentProfile?.strengths]);

  const saveStrengths = useCallback(async () => {
    setSavingStrengths(true);
    try {
      const res = await gw.request("agent.profile.update", { agentId, strengths });
      if (!res.ok) throw new Error("Failed to save");
      setStrengthsDirty(false);
      agentsMonitor.refresh();
      toast.success("Strengths saved");
    } catch (err) {
      toast.error(`Failed to save: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingStrengths(false);
    }
  }, [gw, agentId, strengths]);

  // Preloaded skills state
  const [preloaded, setPreloaded] = useState<string[]>(agentProfile?.preloadSkills ?? []);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setPreloaded(agentProfile?.preloadSkills ?? []); }, [agentProfile?.preloadSkills]);
  useEffect(() => { if (pickerOpen) setTimeout(() => searchRef.current?.focus(), 0); }, [pickerOpen]);

  // Close picker on click outside
  useEffect(() => {
    if (!pickerOpen) return;
    const handler = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
        setSearch("");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [pickerOpen]);

  const preloadSet = useMemo(() => new Set(preloaded), [preloaded]);

  const persist = useCallback(async (next: string[]) => {
    setPreloaded(next);
    setSaving(true);
    try {
      const res = await gw.request("agent.profile.update", { agentId, preloadSkills: next });
      if (!res.ok) { toast.error("Failed to update preloaded skills"); setPreloaded(preloaded); }
      else agentsMonitor.refresh();
    } catch {
      toast.error("Failed to update preloaded skills");
      setPreloaded(preloaded);
    } finally {
      setSaving(false);
    }
  }, [gw, agentId, preloaded]);

  const addSkill = useCallback((name: string) => {
    if (!preloadSet.has(name)) persist([...preloaded, name]);
    setPickerOpen(false);
    setSearch("");
  }, [persist, preloaded, preloadSet]);

  const removeSkill = useCallback((name: string) => {
    persist(preloaded.filter((s) => s !== name));
  }, [persist, preloaded]);

  // Candidate skills for the picker: deferred skills not already preloaded, excluding catalogues
  const candidates = useMemo(() => {
    const q = search.toLowerCase();
    return deferred
      .filter((s) => !s.name.startsWith("skill-catalogue") && !preloadSet.has(s.name))
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description?.toLowerCase().includes(q));
  }, [deferred, preloadSet, search]);

  // Resolve skill metadata for preloaded names
  const skillMap = useMemo(() => new Map(skills.map((s) => [s.name, s])), [skills]);

  return (
    <div className="space-y-6">
      {/* Strengths / profession */}
      {agentProfile && (
        <div>
          <h3 className="text-sm font-medium text-foreground mb-1.5">Strengths</h3>
          <textarea
            value={strengths}
            onChange={(e) => { setStrengths(e.target.value); setStrengthsDirty(true); }}
            rows={3}
            className="w-full max-w-2xl px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y placeholder:text-muted-foreground"
            placeholder="Describe what this agent is best at (and what to avoid assigning to it)..."
          />
          <div className="flex items-center gap-3 mt-1.5">
            <p className="text-xs text-muted-foreground flex-1">
              The coordinator reads this to decide which agent to assign tasks to.
            </p>
            {strengthsDirty && (
              <button
                onClick={saveStrengths}
                disabled={savingStrengths}
                className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
              >
                {savingStrengths ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                Save
              </button>
            )}
          </div>
        </div>
      )}

      {/* Preloaded skills */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <h3 className="text-sm font-medium text-foreground">
            Preloaded skills
          </h3>
          <span className="text-xs text-muted-foreground">
            Auto-read at session start
          </span>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          {preloaded.map((name) => {
            const meta = skillMap.get(name);
            return (
              <span
                key={name}
                className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 rounded-full bg-primary/10 text-primary text-sm border border-primary/20"
              >
                {meta?.emoji && <span className="text-xs">{meta.emoji}</span>}
                {name}
                <button
                  onClick={() => removeSkill(name)}
                  disabled={saving}
                  className="ml-0.5 p-0.5 rounded-full hover:bg-primary/20 transition-colors"
                  title={`Remove ${name}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })}
          <div className="relative" ref={pickerRef}>
            <button
              onClick={() => setPickerOpen(!pickerOpen)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-dashed border-muted-foreground/30 text-sm text-muted-foreground hover:border-foreground/50 hover:text-foreground transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              Add
            </button>
            {pickerOpen && (
              <div className="absolute left-0 top-full mt-1 z-50 w-96 rounded-lg border border-border bg-popover shadow-lg">
                <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
                  <Search className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                  <input
                    ref={searchRef}
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search skills..."
                    className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                  />
                  {search && (
                    <button onClick={() => setSearch("")} className="text-muted-foreground hover:text-foreground">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="max-h-72 overflow-y-auto">
                  {candidates.length === 0 ? (
                    <p className="text-sm text-muted-foreground p-4">
                      {search ? "No matching skills" : "All available skills are already preloaded"}
                    </p>
                  ) : (
                    candidates.map((s) => (
                      <button
                        key={s.name}
                        onClick={() => addSkill(s.name)}
                        className="w-full flex flex-col gap-0.5 px-3 py-2 text-left hover:bg-accent/50 transition-colors border-b border-border/30 last:border-b-0"
                      >
                        <span className="flex items-center gap-1.5">
                          {s.emoji && <span className="text-sm">{s.emoji}</span>}
                          <span className="text-sm font-medium text-foreground">{s.name}</span>
                        </span>
                        {s.description && (
                          <span className="text-xs text-muted-foreground line-clamp-2 pl-0.5">{s.description}</span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
          {saving && <Loader2 className="w-3.5 h-3.5 text-muted-foreground animate-spin" />}
        </div>
        {preloaded.length === 0 && !pickerOpen && (
          <p className="text-xs text-muted-foreground mt-2">No skills preloaded. Click + Add to select skills this agent should read at the start of every session.</p>
        )}
      </div>

      {/* Core skills */}
      <div>
        <h3 className="text-sm font-medium text-foreground mb-2">
          Core skills
          <span className="text-muted-foreground font-normal ml-1.5">({core.length})</span>
        </h3>
        {core.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">No core skills for this role.</p>
        ) : (
          <div className="grid gap-2">
            {core.map((s) => (
              <div key={s.name} className="flex items-start gap-3 px-3 py-2 rounded-lg border border-border bg-card">
                {s.emoji && <span className="text-base mt-0.5">{s.emoji}</span>}
                <div className="min-w-0 flex-1">
                  <span className="text-sm font-medium text-foreground">{s.name}</span>
                  <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{s.description}</p>
                </div>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary flex-shrink-0">core</span>
              </div>
            ))}
          </div>
        )}
      </div>

    </div>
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
// Chats tab -- full embedded chat with sessions sidebar
// ---------------------------------------------------------------------------

function AgentChatsPage({ agentId, agentName }: { agentId: string; agentName: string }) {
  const gw = useContext(GatewayContext);
  const [allSessions, setAllSessions] = useState<SessionRow[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined);
  const [activeMessages, setActiveMessages] = useState<SessionMessage[] | undefined>(undefined);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [chatNonce, setChatNonce] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  // Fetch recent sessions (capped at 20)
  useEffect(() => {
    if (!agentId || gw.status !== "connected") {
      setSessionsLoading(false);
      return;
    }
    setSessionsLoading(true);
    gw.request("sessions.list", {
      agentId,
      includeDerivedTitles: true,
      includeLastMessage: true,
    }).then((res) => {
      if (res.ok && res.payload) {
        const all = (res.payload as { sessions?: SessionRow[] }).sessions ?? [];
        setAllSessions(all.slice(0, 20));
      }
      setSessionsLoading(false);
    }).catch(() => setSessionsLoading(false));
  }, [agentId, gw]);

  // Server-side search via Meili
  const { results: searchResults, loading: searchLoading } = useSearch({
    query: search,
    type: "session",
    filter: `agent_id = "${agentId}"`,
    limit: 20,
    debounceMs: 250,
  });

  const searchSessions = useMemo<SessionRow[]>(() => {
    if (!search || !searchResults) return [];
    return searchResults.hits
      .filter((h) => h.session_key)
      .map((h) => ({
        key: h.session_key!,
        kind: "session",
        label: h.session_title || undefined,
        derivedTitle: h.session_title || h.title || undefined,
        displayName: h.session_title || h.title || h.session_key!,
        updatedAt: h.updated_at ? new Date(h.updated_at).getTime() : null,
      } as SessionRow));
  }, [search, searchResults]);

  const handleOpenSession = async (key: string) => {
    if (key === activeKey) return;
    setLoadingHistory(true);
    try {
      const res = await gw.request("chat.history", { sessionKey: key, limit: 500 });
      const raw = (res.ok && res.payload)
        ? ((res.payload as { messages?: unknown[] }).messages ?? [])
        : [];
      const messages: SessionMessage[] = [];
      for (const msg of raw as Array<{ role?: string; content?: unknown; text?: string }>) {
        if (msg.role !== "user" && msg.role !== "assistant") continue;
        const content = Array.isArray(msg.content) && msg.content.length > 0
          ? msg.content
          : typeof msg.content === "string" && msg.content
            ? msg.content
            : typeof msg.text === "string" && msg.text
              ? msg.text
              : null;
        if (!content) continue;
        messages.push({ role: msg.role as "user" | "assistant", content: content as SessionMessage["content"] });
      }
      setActiveKey(key);
      setActiveMessages(messages);
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleNewChat = () => {
    setActiveKey(undefined);
    setActiveMessages(undefined);
    setChatNonce((n) => n + 1);
  };

  const runtimeKey = activeKey ?? `new:${agentId}:${chatNonce}`;

  const filtered = search ? searchSessions : allSessions;
  const listLoading = search ? searchLoading : sessionsLoading;

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full overflow-hidden">
      {/* Sessions sidebar -- collapsible */}
      <div
        className={`shrink-0 border-r border-border flex flex-col overflow-hidden transition-[width] duration-200 min-w-0 ${
          sidebarOpen ? "w-56" : "w-10"
        }`}
      >
        {sidebarOpen ? (
          <>
            <div className="flex items-center gap-2 pr-3 pt-3 pb-2 min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-muted-foreground" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search..."
                  className="w-full bg-muted rounded-md pl-6 pr-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
              <button
                onClick={handleNewChat}
                className="shrink-0 p-1.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                title="New chat"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setSidebarOpen(false)}
                className="shrink-0 p-1 rounded-md text-muted-foreground hover:text-foreground transition-colors"
                title="Collapse sidebar"
              >
                <PanelLeftClose className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto pr-3 pb-3">
              {listLoading ? (
                <div className="py-4 text-center">
                  <Loader2 className="w-4 h-4 animate-spin mx-auto text-muted-foreground" />
                </div>
              ) : filtered.length === 0 ? (
                <div className="text-xs text-muted-foreground py-4 text-center">
                  {search ? "No matching chats" : "No chats yet"}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {filtered.map((s) => {
                    const title = sessionTitle(s);
                    const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
                    const isActive = s.key === activeKey;
                    return (
                      <button
                        key={s.key}
                        onClick={() => void handleOpenSession(s.key)}
                        className={`w-full text-left px-2 py-2 rounded-md transition-colors ${
                          isActive
                            ? "bg-accent text-foreground"
                            : "hover:bg-accent/50 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <div className="text-xs font-medium truncate">{title}</div>
                        {age && <div className="text-[10px] text-muted-foreground mt-0.5">{age}</div>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center pt-3 gap-2">
            <button
              onClick={() => setSidebarOpen(true)}
              className="p-1.5 rounded-md text-muted-foreground hover:text-foreground transition-colors"
              title="Show chat history"
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <button
              onClick={handleNewChat}
              className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              title="New chat"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
      {/* Chat area */}
      <div className="flex-1 min-w-0 relative overflow-hidden">
        {loadingHistory && (
          <div className="absolute inset-0 bg-background/50 flex items-center justify-center z-10">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        )}
        <ChatArtifactWorkspace
          key={runtimeKey}
          agentName={agentId}
          sessionKey={activeKey}
          initialMessages={activeMessages}
          onNewChat={handleNewChat}
          placeholder={`Ask ${agentName} something...`}
          className="h-full w-full min-w-0"
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chats tab -- legacy session list (kept for reference, replaced by AgentChatsPage)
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
  size = "md",
}: {
  agentId: string;
  avatarUrl?: string;
  emoji?: string;
  fallback: string;
  color: string;
  gw: any;
  size?: "md" | "lg";
}) {
  const sizeClasses = size === "lg"
    ? { box: "w-[136px] h-[136px] rounded-2xl", text: "text-5xl", icon: "w-7 h-7" }
    : { box: "w-16 h-16 rounded-2xl", text: "text-2xl", icon: "w-5 h-5" };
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
          <img src={avatarUrl} alt="Avatar" className={`${sizeClasses.box} object-cover`} />
        ) : (
          <div className={`${sizeClasses.box} ${color} flex items-center justify-center ${sizeClasses.text} font-bold text-foreground/60`}>
            {emoji || fallback}
          </div>
        )}
        <div className="absolute inset-0 rounded-2xl bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
          {uploading ? (
            <Loader2 className={`${sizeClasses.icon} text-white animate-spin`} />
          ) : (
            <Camera className={`${sizeClasses.icon} text-white`} />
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
  centered,
}: {
  name: string;
  editing: boolean;
  draft: string;
  saving: boolean;
  onDraftChange: (v: string) => void;
  onEdit: () => void;
  onSave: (name: string) => void;
  onCancel: () => void;
  centered?: boolean;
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
    <div className={`flex items-center gap-2 group ${centered ? "justify-center" : ""}`}>
      <h1 className={`font-bold text-foreground capitalize truncate ${centered ? "text-lg" : "text-2xl"}`}>{name}</h1>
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
  onClear,
}: {
  models: ModelChoice[];
  currentModel?: string;
  saving: boolean;
  onEdit: () => void;
  onClear?: () => void;
}) {
  const current = models.find(
    (m) => currentModel === `${m.provider}/${m.id}` || currentModel === m.id,
  );
  const label = current?.name ?? currentModel;

  if (!label && models.length === 0) return null;

  return (
    <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/50 pl-2.5 pr-1 py-1">
      {saving ? (
        <Loader2 className="w-3 h-3 animate-spin text-muted-foreground mr-0.5" />
      ) : null}
      <button
        type="button"
        onClick={onEdit}
        disabled={saving}
        className="text-xs font-mono text-muted-foreground hover:text-foreground transition-colors truncate max-w-[200px]"
        title="Change model"
      >
        {label || "No model"}
      </button>
      {currentModel && onClear && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          disabled={saving}
          className="p-0.5 rounded text-muted-foreground/40 hover:text-destructive transition-colors disabled:opacity-50"
          title="Clear model (use default)"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Security group label (inline dropdown)
// ---------------------------------------------------------------------------

function SecurityGroupLabel({
  groups,
  currentGroup,
  saving,
  onChange,
  newGroupName,
  onNewGroupNameChange,
  onCreateGroup,
  creatingGroup,
}: {
  groups: { id: string; name: string; memberCount?: number }[];
  currentGroup: { id: string; name: string } | null;
  saving: boolean;
  onChange: (groupId: string) => void;
  newGroupName: string;
  onNewGroupNameChange: (v: string) => void;
  onCreateGroup: () => void;
  creatingGroup: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setShowCreate(false);
        onNewGroupNameChange("");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open, onNewGroupNameChange]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={saving}
        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
      >
        <Shield className="w-3 h-3" />
        {saving ? (
          <Loader2 className="w-3 h-3 animate-spin" />
        ) : (
          <span className="truncate max-w-[120px]">{currentGroup?.name ?? "None"}</span>
        )}
        <ChevronDown className={`w-3 h-3 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="absolute left-0 top-full mt-1 z-50 w-52 rounded-lg border border-border bg-popover shadow-lg">
          <div className="py-1">
            <button
              type="button"
              onClick={() => { onChange(""); setOpen(false); }}
              className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs transition-colors ${
                !currentGroup ? "text-primary bg-primary/5" : "text-foreground hover:bg-accent/50"
              }`}
            >
              None
              {!currentGroup && <Check className="w-3 h-3 ml-auto text-primary" />}
            </button>
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => { onChange(g.id); setOpen(false); }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs transition-colors ${
                  currentGroup?.id === g.id ? "text-primary bg-primary/5" : "text-foreground hover:bg-accent/50"
                }`}
              >
                <span className="truncate">{g.name}</span>
                {typeof g.memberCount === "number" && (
                  <span className="text-[10px] text-muted-foreground/50 ml-auto tabular-nums">{g.memberCount}</span>
                )}
                {currentGroup?.id === g.id && <Check className="w-3 h-3 flex-shrink-0 text-primary" />}
              </button>
            ))}
          </div>
          <div className="border-t border-border p-2">
            {!showCreate ? (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="w-full flex items-center gap-1.5 px-1 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors rounded"
              >
                <Plus className="w-3 h-3" />
                New group
              </button>
            ) : (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={newGroupName}
                  onChange={(e) => onNewGroupNameChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newGroupName.trim()) { onCreateGroup(); setShowCreate(false); setOpen(false); }
                    if (e.key === "Escape") { setShowCreate(false); onNewGroupNameChange(""); }
                  }}
                  placeholder="Group name"
                  className="flex-1 text-xs bg-transparent border border-border rounded px-2 py-1 text-foreground outline-none focus:ring-1 focus:ring-ring"
                  autoFocus
                  disabled={creatingGroup}
                />
                <button
                  type="button"
                  onClick={() => { onCreateGroup(); setShowCreate(false); setOpen(false); }}
                  disabled={creatingGroup || !newGroupName.trim()}
                  className="p-1 text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                >
                  {creatingGroup ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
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
