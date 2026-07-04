import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { Pencil, X, Loader2, Check, ChevronLeft, ChevronRight, ChevronDown, Clock, FolderOpen, FolderPlus, Camera, Upload, Plus, Search, Shield, Save, Trash2, AlertTriangle, PanelLeft, PanelLeftClose, Link } from "lucide-react";
import { useContext, useState, useCallback, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import PageShell from "@/components/PageShell";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast } from "sonner";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { AvatarUpload } from "@/components/AvatarUpload";
import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { modelListsEqual } from "@/components/model-routing";
import { findAgentRule, listRefModels, useRoutingApi, withAgentRule } from "@/gateway/routing";
import { useAgentsMonitor, useAgentFiles, useConnectedModels, updateAgent, useAgentSessions, useSkillList, useSecurityGroups, useAgentSecurityGroup, setAgentSecurityGroup, createSecurityGroup, deleteAgent, getSkillDefaults, saveSkillsConfig, useAgentTags, useAllTags, setAgentTagsRpc } from "@/monitors/hooks";
import type { SkillsConfig } from "@/monitors/hooks";
import type { SkillEntry } from "@/monitors/skills";
import { isNanoSkill } from "@/monitors/skills";
import SkillPreviewModal from "@/components/skills/SkillPreviewModal";
import { agentsMonitor, skillsMonitor } from "@/monitors/instances";
import type { AgentProfile } from "@/monitors/agents";
import type { ModelChoice, SessionRow as SessionRowData } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import { useGatewayStatus } from "@/gateway/hooks";
import { chatDebug } from "@/lib/chat-debug";
import { useSession } from "@/contexts/SessionContext";
import { SessionRow } from "@/components/SessionRow";
import { sessionTitle, formatAge } from "@/components/session-helpers";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { useJobsApi, type NamedWorkspace, type NamedWorkspaceDetail, type Task } from "@/gateway/jobsApi";
import { useDevMode } from "@/contexts/DevModeContext";
import { PromptTab } from "@/components/PromptTab";
import { usePromptConfig } from "@/monitors/hooks";
import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";
import { AgentMemoryAccess } from "@/components/agent-memory/AgentMemoryAccess";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import type { SessionMessage } from "@/contexts/SessionContext";
import { extractSeedMeta } from "@/lib/message-converter";
import { useSearch } from "@/gateway/jobsApi";
import { useIsMobile } from "@/hooks/use-mobile";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { handleAvatarError } from "@/lib/agentAvatar";

// -- File tabs we show in the Info view ----------------------------------------

const FILE_TABS = [
  { key: "ROLE.md", label: "Role", safeEdit: true },
  { key: "USER.md", label: "User", safeEdit: true },
  { key: "AGENTS.md", label: "Agents", safeEdit: false },
] as const;

// -- Top-level tabs ------------------------------------------------------------

// Figma labels are mostly singular ("Task", "Chat"); the settings tab reads "Advanced".
// Matches the Agent Detail frame the operator screenshotted.
const BASE_TABS = ["Info", "Skills", "Workspace", "Task", "Chat", "Advanced"] as const;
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
  planning: "bg-brand-icon",
  approved: "bg-blue-500",
  claimed: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
  dropped: "bg-muted-foreground/50",
  cancelled: "bg-destructive/70",
};

// ---------------------------------------------------------------------------

export default function AgentDetail() {
  const { name: agentId } = useParams<{ name: string }>();
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { status: gwStatus } = useGatewayStatus();
  const { data: agentsState } = useAgentsMonitor();
  const agents = agentsState?.agents ?? [];
  const agentIndex = agents.findIndex((a) => a.id === agentId);
  const agent = agentIndex >= 0 ? agents[agentIndex] : null;
  // useAgentFiles still needed for page-level loading state
  const { files, loading } = useAgentFiles(agentId);
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels();
  const routingApi = useRoutingApi();
  const sessionsState = useAgentSessions(agentId);
  const allSkills = useSkillList();
  const api = useJobsApi();
  const { devMode } = useDevMode();
  const agentTabs = useMemo<AgentTab[]>(() => {
    const tabs = devMode ? [...BASE_TABS, ...DEV_TABS] : [...BASE_TABS];
    if (agentId === "passthrough") return tabs.filter((t) => t !== "Skills");
    return tabs;
  }, [devMode, agentId]);

  // Resolve the agent's named workspaces:
  //   kind="agent"  → agent working directory (Workspace tab)
  //   kind="files"  → agent config directory (Files tab)
  const [agentWorkspace, setAgentWorkspace] = useState<NamedWorkspaceDetail | null>(null);
  const agentExplorerRef = useRef<WorkspaceExplorerHandle>(null);
  useEffect(() => {
    if (!agentId || gwStatus !== "connected") return;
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
  }, [agentId, gwStatus, api]);

  const [searchParams] = useSearchParams();
  // Parse tab/subtab from URL path: /agents/:name/:tab?/:subtab?
  // Also support legacy query params (?tab=&subtab=) for backwards compat
  const wildcard = useParams()["*"] ?? "";
  const pathSegments = wildcard.split("/").filter(Boolean);
  const urlTab = pathSegments[0] ?? searchParams.get("tab") ?? null;
  const urlSubTab = pathSegments[1] ?? searchParams.get("subtab") ?? null;

  const [topTab, setTopTabState] = useState<AgentTab>(() => {
    if (urlTab) {
      const match = agentTabs.find((t) => t.toLowerCase() === urlTab.toLowerCase());
      if (match) return match;
    }
    return "Info";
  });
  const setTopTab = useCallback((tab: AgentTab) => {
    setTopTabState(tab);
    const base = `/agents/${agentId}`;
    if (tab === "Info") navigate(base, { replace: true });
    else navigate(`${base}/${tab.toLowerCase()}`, { replace: true });
  }, [navigate, agentId]);
  const [advancedSubTab, setAdvancedSubTabState] = useState<AdvancedSubTab>(() => {
    if (urlSubTab) {
      const match = (["models", "voice", "tools", "prompt", "memory", "dangerous"] as AdvancedSubTab[]).find((t) => t === urlSubTab);
      if (match) return match;
    }
    return "models";
  });
  const setAdvancedSubTab = useCallback((tab: AdvancedSubTab) => {
    setAdvancedSubTabState(tab);
    const base = `/agents/${agentId}/advanced`;
    if (tab === "models") navigate(base, { replace: true });
    else navigate(`${base}/${tab}`, { replace: true });
  }, [navigate, agentId]);
  const handleSubTabChange = useCallback((subtab: string) => {
    navigate(`/agents/${agentId}/${topTab.toLowerCase()}/${subtab}`, { replace: true });
  }, [navigate, agentId, topTab]);

  // Hide the Prompt sub-tab entirely for passthrough agents (mode: "none")
  // -- there's nothing to inspect when the base prompt is stripped.
  const { config: agentPromptConfig } = usePromptConfig(agentId);
  const showPromptSubTab = agentPromptConfig?.basePrompt.mode !== "none";
  const [modelSaving, setModelSaving] = useState(false);
  const [modelListLoading, setModelListLoading] = useState(true);
  const serverModelList = useRef<string[]>([]);
  const [agentModelList, setAgentModelList] = useState<string[]>([]);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameSaving, setNameSaving] = useState(false);

  // Security groups
  const { groups: securityGroups, refetch: refetchGroups } = useSecurityGroups();
  const { group: agentGroup, refetch: refetchAgentGroup } = useAgentSecurityGroup(agentId);
  const [secGroupSaving, setSecGroupSaving] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [pendingGroupSwitch, setPendingGroupSwitch] = useState<{ groupId: string; groupName: string } | null>(null);

  // Agent tags
  const { tags: agentTagsList, refetch: refetchAgentTags } = useAgentTags(agentId);
  const { tags: allTagsList, refetch: refetchAllTags } = useAllTags();
  const [tagsSaving, setTagsSaving] = useState(false);

  // Pending skill-import chat session (from drag-drop on Skills tab)
  const [pendingImportChat, setPendingImportChat] = useState<PendingSession | null>(null);

  const handleStartImportChat = useCallback((pending: PendingSession) => {
    setPendingImportChat(pending);
    setTopTab("Chat");
  }, [setTopTab]);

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

  const handleRemoveTag = useCallback(async (tagToRemove: string) => {
    if (!agentId || tagsSaving) return;
    setTagsSaving(true);
    try {
      await setAgentTagsRpc(gw, agentId, agentTagsList.filter((t) => t !== tagToRemove));
      refetchAgentTags();
      refetchAllTags();
      await agentsMonitor.refresh();
    } catch (err) {
      toast.error(`Failed to remove tag: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTagsSaving(false);
    }
  }, [agentId, tagsSaving, agentTagsList, gw, refetchAgentTags, refetchAllTags]);

  const handleAddTag = useCallback(async (tag: string) => {
    if (!agentId || tagsSaving || agentTagsList.includes(tag)) return;
    setTagsSaving(true);
    try {
      await setAgentTagsRpc(gw, agentId, [...agentTagsList, tag]);
      refetchAgentTags();
      refetchAllTags();
      await agentsMonitor.refresh();
    } catch (err) {
      toast.error(`Failed to add tag: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTagsSaving(false);
    }
  }, [agentId, tagsSaving, agentTagsList, gw, refetchAgentTags, refetchAllTags]);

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

  // Load the agent's model chain from the Model Router (the rule scoped to
  // this agent in the routing store -- replaces the old agents.list[].model
  // config key, which is migrated and no longer read).
  useEffect(() => {
    if (!agentId || gwStatus !== "connected") return;
    let cancelled = false;
    setModelListLoading(true);
    routingApi.getTable().then((table) => {
      if (cancelled) { return; }
      const rule = findAgentRule(table, agentId);
      const list = listRefModels(table, rule?.use);
      serverModelList.current = list;
      setAgentModelList(list);
      setModelListLoading(false);
    }).catch(() => { if (!cancelled) setModelListLoading(false); });
    return () => { cancelled = true; };
  }, [agentId, gwStatus, routingApi]);

  const agentModelDirty = !modelListsEqual(agentModelList, serverModelList.current);

  const handleAgentModelApply = async () => {
    if (!agentId) return;
    setModelSaving(true);
    try {
      // Read-modify-write the routing table: upsert (or drop, when emptied)
      // the agent-scoped rule. Applies on the next message -- no restart.
      const table = await routingApi.getTable();
      await routingApi.setTable(withAgentRule(table, agentId, agentModelList));
      serverModelList.current = [...agentModelList];
      await agentsMonitor.refresh();
      toast.success(agentModelList.length > 0 ? `Model routing updated` : "Model cleared (using default)");
    } catch (err) {
      setAgentModelList(serverModelList.current);
      toast.error(`Failed to update model: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const handleAgentModelDiscard = () => {
    setAgentModelList(serverModelList.current);
  };

  // -- Loading state --------------------------------------------------------

  if (loading && files.length === 0 && !agent) {
    return (
      <PageShell maxWidth="full">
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
  // `compactHeader` shrinks the agent header + hides strengths/tags; applies
  // to tabs that prefer maximum vertical space for their content (Chats and
  // Advanced). `chatBody` is narrower: only Chats renders the full-height
  // AgentChatsPage body. All other tabs render the normal constrained body.
  const compactHeader = topTab === "Chat" || topTab === "Advanced";
  const chatBody = topTab === "Chat";
  const compact = compactHeader; // kept for the header JSX branches below

  const agentHeaderJSX = (
    <>
      <div className={`flex items-start transition-all duration-150 ease-in-out ${compact ? "gap-3 items-center" : "gap-3 sm:gap-5"}`}>
        <div className={`relative shrink-0 transition-all duration-150 ease-in-out ${compact ? "scale-[0.35] origin-top-left -mr-[88px] -mb-[88px]" : ""}`}>
          {/* Render md on mobile (64×64), lg on sm+ (136×136). Two
              AvatarEditable instances rather than a CSS scale so the
              clickable file-input region and emoji glyph stay correctly
              sized for each breakpoint. */}
          <div className="sm:hidden">
            <AvatarEditable
              agentId={agentId!}
              avatarUrl={avatarUrl}
              emoji={emoji}
              fallback={name[0]?.toUpperCase() ?? "?"}
              color={color}
              gw={gw}
              size="md"
            />
            {agent?.sandbox ? <AgentAvatarLock size="md" className="!bottom-1 !right-1" /> : null}
          </div>
          <div className="hidden sm:block">
            <AvatarEditable
              agentId={agentId!}
              avatarUrl={avatarUrl}
              emoji={emoji}
              fallback={name[0]?.toUpperCase() ?? "?"}
              color={color}
              gw={gw}
              size="lg"
            />
            {agent?.sandbox ? <AgentAvatarLock size="lg" className="!bottom-1 !right-1" /> : null}
          </div>
        </div>
        <div className="flex-1 min-w-0 w-full space-y-2.5">
          {/* flex-wrap so the "Default agent" badge falls to a second line
              when the name is long instead of clipping past the right edge. */}
          <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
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
              <span className="text-[10px] sm:text-[11px] font-medium px-1.5 sm:px-2 py-0.5 rounded-full bg-primary/10 text-primary shrink-0">Default agent</span>
            )}
          </div>
          <div className={`grid transition-all duration-150 ease-in-out ${compact ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"}`}>
            <div className="overflow-hidden">
              {agent?.profile?.strengths && (
                <p className="text-sm text-muted-foreground leading-relaxed">{agent.profile.strengths}</p>
              )}
              <div className="flex flex-wrap items-center gap-3 mt-2.5">
                <AgentTagsEditor
                  currentTags={agentTagsList}
                  allTags={allTagsList}
                  saving={tagsSaving}
                  onAdd={handleAddTag}
                  onRemove={handleRemoveTag}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );

  /*
   * Figma Agent Detail tab strip — pill style inside a rounded card,
   * matching the Job Detail tab strip and the rest of the design system
   * since the last Figma pass. Active = navy filled pill (rounded-lg),
   * inactive = transparent muted text + soft accent hover.
   */
  const tabBarJSX = (sticky: boolean) => (
    <div className={`${sticky ? "sticky top-0 z-10 " : ""}bg-card rounded-lg border border-border px-1.5 sm:px-2 py-1.5 sm:py-2 flex items-center gap-0.5 sm:gap-1 overflow-x-auto scrollbar-none`}>
      {agentTabs.map((tab) => (
        <button
          key={tab}
          onClick={() => setTopTab(tab)}
          className={`px-2.5 sm:px-4 py-1.5 sm:py-2 text-xs sm:text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
            topTab === tab
              ? "bg-sidebar-primary text-sidebar-primary-foreground hover:bg-sidebar-primary/90 shadow-sm"
              : "text-muted-foreground hover:text-foreground hover:bg-accent"
          }`}
        >
          {tab}
        </button>
      ))}
    </div>
  );

  return (
    <div className={`flex min-w-0 flex-col ${chatBody ? "h-full overflow-hidden" : "h-full overflow-auto"}`} style={{ scrollbarGutter: "stable" }}>
      {/* Header + tabs -- always mounted, transitions between compact/full */}
      <div className={`shrink-0 px-6 w-full transition-all duration-150 ease-in-out ${compactHeader ? "pt-3 space-y-2" : "pt-6 space-y-6"}`}>
        {agentHeaderJSX}
        {tabBarJSX(false)}
      </div>

      {/* Chat body -- full width, flex-fills remaining height */}
      {chatBody && (
        <div className="flex-1 min-h-0 min-w-0 overflow-hidden w-full border-t border-border">
          {agentId && (
            <AgentChatsPage agentId={agentId} agentName={name} namedWorkspaceId={agentWorkspace?.workspace.id} pendingSession={pendingImportChat} onPendingConsumed={() => setPendingImportChat(null)} />
          )}
        </div>
      )}

      {/* Non-chat tab body -- full-width to match the rest of the app */}
      {!chatBody && (
          <div className="px-6 pt-6 pb-6 space-y-6 w-full">

      {/* Tab content */}
      {topTab === "Task" && (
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
        <SkillsTab agentId={agentId!} agentProfile={agent?.profile} skills={allSkills} workspaceId={agentWorkspace?.workspace.id} onStartImportChat={handleStartImportChat} initialSubTab={urlSubTab ?? undefined} onSubTabChange={handleSubTabChange} />
      )}

      {topTab === "Info" && (
        <InfoTab
          workspaceId={agentWorkspace?.workspace.id}
          initialSubTab={urlSubTab ?? undefined}
          onSubTabChange={handleSubTabChange}
        />
      )}

      {topTab === "Advanced" && (
        <div>
          {/* Sub-tab bar -- pill style */}
          <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background pt-1 -mt-1 pb-0 mb-6">
            {ADVANCED_SUB_TABS.filter((t) => showPromptSubTab || t.key !== "prompt").map((tab) => (
              <button
                key={tab.key}
                onClick={() => setAdvancedSubTab(tab.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-full transition-colors whitespace-nowrap ${
                  advancedSubTab === tab.key
                    ? tab.key === "dangerous" ? "bg-destructive text-destructive-foreground" : "bg-primary text-primary-foreground"
                    : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {advancedSubTab === "models" && (
            <div className="bg-card border border-border rounded-xl p-5">
              <ModelRoutingEditor
                modelList={agentModelList}
                onChange={setAgentModelList}
                connectedModels={connectedModels}
                connectedProviders={connectedProviders}
                saving={modelSaving}
                showActions
                isDirty={agentModelDirty}
                onApply={() => void handleAgentModelApply()}
                onDiscard={handleAgentModelDiscard}
                label="Model Routing"
                subtitle="Primary model first, then fallbacks. Falls back through auth profiles within a provider before moving to the next model."
              />
            </div>
          )}

          {advancedSubTab === "voice" && agentId && (
            <AgentVoiceEditor agentId={agentId} />
          )}

          {advancedSubTab === "tools" && agentId && (
            <AgentToolsTab agentId={agentId} agentLabel={agent?.name} />
          )}

          {advancedSubTab === "memory" && agentId && (
            <div className="bg-card border border-border rounded-xl p-5">
              <AgentMemoryAccess agentId={agentId} />
            </div>
          )}

          {advancedSubTab === "prompt" && showPromptSubTab && agentId && (
            <PromptTab
              agentId={agentId}
              profile={agent?.profile}
              agents={(agentsState?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))}
            />
          )}

          {advancedSubTab === "dangerous" && (
            <div className="space-y-6">
              {agent && !agent.isDefault && (
                <div className="rounded-lg border border-brand-icon/30 bg-brand-icon/5 p-5">
                  <h3 className="text-sm font-bold text-foreground mb-1">Make default agent</h3>
                  <p className="text-sm text-muted-foreground mb-4">
                    Route the &ldquo;main&rdquo; chat surface and unprefixed messages to this agent. Useful for orchestrators that delegate to other agents. Only one default at a time.
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const res = await gw.request("agent.setDefault", { agentId });
                        if (res.ok) {
                          toast.success(`${name} is now the default agent.`);
                        } else {
                          toast.error(res.error?.message || (res.payload as { message?: string })?.message || "Failed to set default agent.");
                        }
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : "Failed to set default agent.");
                      }
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
                  >
                    Make {name} the default
                  </button>
                </div>
              )}

              {agent && !agent.isDefault ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <AlertTriangle className="w-4 h-4 text-destructive" />
                    <h3 className="text-sm font-bold text-destructive">Danger zone</h3>
                  </div>
                  <p className="text-sm text-muted-foreground mb-4">
                    Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
                  </p>
                  <button
                    type="button"
                    onClick={() => setDeleteStep(1)}
                    className="inline-flex items-center gap-2 px-5 py-2 rounded-full border border-destructive text-destructive text-sm font-semibold hover:bg-destructive hover:text-destructive-foreground transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete this agent
                  </button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground py-12 text-center">
                  This is the default agent. To make a different agent the default, open that agent's Advanced → Dangerous tab.
                </p>
              )}
            </div>
          )}
        </div>
      )}

          </div>
      )}

      {/* Modals -- always mounted */}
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
                className="px-3 py-1.5 text-sm rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                Continue
              </button>
            </div>
          </div>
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
            <p className="text-xs text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))] mb-3">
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
                className="px-3 py-1.5 text-sm rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors"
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
            <p className="text-xs text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))] mb-4">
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
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors disabled:opacity-50"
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
    </div>
  );
}

// ---------------------------------------------------------------------------
// (ProfileTab removed -- strengths editor is now in SkillsTab)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Skills tab -- shows which skills this agent sees (core vs catalogue)
// ---------------------------------------------------------------------------

type SkillTier = "force-loaded" | "hinted" | "discoverable";
type SkillFilter = "all" | SkillTier;

const FILTER_LABELS: Record<SkillFilter, string> = {
  all: "All",
  "force-loaded": "Force-loaded",
  hinted: "Hinted",
  discoverable: "Discoverable",
};

const TIER_ORDER: Record<SkillTier, number> = { "force-loaded": 0, hinted: 1, discoverable: 2 };
const TIER_HEADING: Record<SkillTier, string> = {
  "force-loaded": "Force-loaded",
  hinted: "Hinted",
  discoverable: "Discoverable",
};
const TIER_SUBTEXT: Record<SkillTier, string> = {
  "force-loaded": "Full content injected into prompt",
  hinted: "Name + description linked in prompt",
  discoverable: "Found via skills_search tool",
};
const TIER_BADGE: Record<SkillTier, string> = {
  "force-loaded": "bg-primary/10 text-primary",
  hinted: "bg-warning/10 text-warning",
  discoverable: "bg-muted text-muted-foreground",
};

const SKILLS_PAGE_SIZE = 50;

interface PendingSession { key: string; message: string }

type SkillsSubTab = "select" | "strengths" | "import";
const SKILLS_SUB_TABS: { key: SkillsSubTab; label: string }[] = [
  { key: "select", label: "Select" },
  { key: "strengths", label: "Strengths" },
  { key: "import", label: "Import" },
];

type AdvancedSubTab = "models" | "voice" | "tools" | "prompt" | "memory" | "dangerous";
const ADVANCED_SUB_TABS: { key: AdvancedSubTab; label: string }[] = [
  { key: "models", label: "Models" },
  { key: "voice", label: "Voice" },
  { key: "tools", label: "Tools" },
  { key: "prompt", label: "Prompt" },
  { key: "memory", label: "Memory" },
  { key: "dangerous", label: "Dangerous" },
];

function SkillsTab({ agentId, agentProfile, skills, workspaceId, onStartImportChat, initialSubTab, onSubTabChange }: {
  agentId: string;
  agentProfile?: AgentProfile;
  isDefault?: boolean;
  skills: SkillEntry[];
  workspaceId?: string;
  onStartImportChat?: (pending: PendingSession) => void;
  initialSubTab?: string;
  onSubTabChange?: (tab: string) => void;
}) {
  const gw = useContext(GatewayContext);
  const { status: gwStatus } = useGatewayStatus();
  const [subTab, setSubTabState] = useState<SkillsSubTab>(() => {
    if (initialSubTab) {
      const match = (["select", "strengths", "import"] as SkillsSubTab[]).find((t) => t === initialSubTab);
      if (match) return match;
    }
    return "select";
  });
  const setSubTab = useCallback((tab: SkillsSubTab) => {
    setSubTabState(tab);
    onSubTabChange?.(tab);
  }, [onSubTabChange]);

  // Refresh skills data when entering the Select sub-tab
  useEffect(() => {
    if (subTab === "select") {
      void skillsMonitor.refresh();
    }
  }, [subTab]);

  // Strengths (profile) state
  const [strengths, setStrengths] = useState(agentProfile?.strengths ?? "");
  const [strengthsDirty, setStrengthsDirty] = useState(false);
  const [savingStrengths, setSavingStrengths] = useState(false);

  useEffect(() => { if (agentProfile) { setStrengths(agentProfile.strengths); setStrengthsDirty(false); } }, [agentProfile]);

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

  // Skills config state (force-loaded / hinted)
  const [skillsConfig, setSkillsConfig] = useState<SkillsConfig>({ forceLoaded: [], hinted: [] });
  const [saving, setSaving] = useState(false);

  // Load defaults on mount
  useEffect(() => {
    if (gwStatus === "connected") getSkillDefaults(gw, agentId).then(setSkillsConfig);
  }, [gwStatus, gw, agentId]);

  const forceLoadedSet = useMemo(() => new Set(skillsConfig.forceLoaded), [skillsConfig.forceLoaded]);
  const hintedSet = useMemo(() => new Set(skillsConfig.hinted), [skillsConfig.hinted]);

  const persistSkills = useCallback(async (next: SkillsConfig) => {
    const prev = skillsConfig;
    setSkillsConfig(next);
    setSaving(true);
    try {
      const ok = await saveSkillsConfig(gw, agentId, next);
      if (!ok) { toast.error("Failed to update skills"); setSkillsConfig(prev); }
    } catch {
      toast.error("Failed to update skills");
      setSkillsConfig(prev);
    } finally {
      setSaving(false);
    }
  }, [gw, agentId, skillsConfig]);

  const addForceLoaded = useCallback((name: string) => {
    if (!forceLoadedSet.has(name)) {
      const next = { ...skillsConfig, forceLoaded: [...skillsConfig.forceLoaded, name], hinted: skillsConfig.hinted.filter((s) => s !== name) };
      persistSkills(next);
    }
  }, [persistSkills, skillsConfig, forceLoadedSet]);

  const addHinted = useCallback((name: string) => {
    if (!hintedSet.has(name)) {
      const next = { ...skillsConfig, hinted: [...skillsConfig.hinted, name], forceLoaded: skillsConfig.forceLoaded.filter((s) => s !== name) };
      persistSkills(next);
    }
  }, [persistSkills, skillsConfig, hintedSet]);

  const removeSkill = useCallback((name: string) => {
    const next = { forceLoaded: skillsConfig.forceLoaded.filter((s) => s !== name), hinted: skillsConfig.hinted.filter((s) => s !== name) };
    persistSkills(next);
  }, [persistSkills, skillsConfig]);

  const resetToDefaults = useCallback(async () => {
    const defaults = await getSkillDefaults(gw, agentId);
    persistSkills(defaults);
  }, [gw, agentId, persistSkills]);

  // Search + filter
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const searchRef = useRef<HTMLInputElement>(null);

  // Per-agent skill list. The global skills monitor (the `skills` prop) resolves
  // against MAIN's workspace, so an agent's OWN workspace-installed pack skills
  // (a forged agent's <craft>-core + branches) never appear in its tab. Fetch
  // skills.status for THIS agent so its workspace skills show.
  const [agentSkills, setAgentSkills] = useState<SkillEntry[] | null>(null);
  useEffect(() => {
    if (gwStatus !== "connected" || !agentId) return;
    let cancelled = false;
    void gw.request("skills.status", { agentId }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.payload) {
        setAgentSkills((res.payload as { skills?: SkillEntry[] }).skills ?? []);
      }
    });
    return () => { cancelled = true; };
  }, [gw, gwStatus, agentId, subTab]);
  const effectiveSkills = agentSkills ?? skills;

  // Categorise and filter skills
  const categorised = useMemo(() => {
    return effectiveSkills
      .filter((s) => !s.name.startsWith("skill-catalogue-"))
      // nano-* are prompt-based system skills -- hidden from the agent skills list.
      .filter((s) => !isNanoSkill(s))
      .filter((s) => !s.disabled)
      .map((s) => ({
        ...s,
        tier: (forceLoadedSet.has(s.name) ? "force-loaded" : hintedSet.has(s.name) ? "hinted" : "discoverable") as SkillTier,
      }));
  }, [effectiveSkills, forceLoadedSet, hintedSet]);

  const filtered = useMemo(() => {
    return categorised
      .filter((s) => filter === "all" || s.tier === filter)
      .filter((s) => !search || fuzzyMatch(search, [s.name, s.description ?? ""]))
      .sort((a, b) => (TIER_ORDER[a.tier] - TIER_ORDER[b.tier]) || a.name.localeCompare(b.name));
  }, [categorised, filter, search]);

  const tierCounts = useMemo(() => {
    const c: Record<SkillTier, number> = { "force-loaded": 0, hinted: 0, discoverable: 0 };
    for (const s of categorised) c[s.tier]++;
    return c;
  }, [categorised]);

  // Flat paginated list + preview modal (mirrors the global Skills page).
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<SkillEntry | null>(null);
  // Stops a context-menu-dismissing click from also opening the preview.
  const menuClosedAtRef = useRef(0);
  useEffect(() => { setPage(0); }, [search, filter]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / SKILLS_PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = filtered.slice(safePage * SKILLS_PAGE_SIZE, safePage * SKILLS_PAGE_SIZE + SKILLS_PAGE_SIZE);

  // Drag and drop + URL import
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleUrlImport = useCallback((url: string) => {
    if (!onStartImportChat) return;
    const sessionKey = `agent:${agentId}:aa:${crypto.randomUUID()}`;
    const message = `Please import the skill at this URL using the skill-marketplace skill.\n\nURL: ${url}\n\nUse skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to fetch, scan, and install the skill. If the skill's frontmatter doesn't include an emoji in metadata.openclaw.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;
    onStartImportChat({ key: sessionKey, message });
  }, [agentId, onStartImportChat]);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (!onStartImportChat || !workspaceId) return;

    // Check for dragged URL first
    const uriList = e.dataTransfer.getData("text/uri-list");
    const plainText = e.dataTransfer.getData("text/plain");
    const droppedUrl = (uriList || plainText || "").trim();
    if (droppedUrl && /^https?:\/\//i.test(droppedUrl)) {
      handleUrlImport(droppedUrl);
      return;
    }

    // Collect files from drag -- supports both flat files and folders via webkitGetAsEntry
    const collected: { path: string; file: File }[] = [];

    const items = Array.from(e.dataTransfer.items);
    const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];

    if (entries.length > 0) {
      // Recursive entry reader
      const readEntry = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
        if (entry.isFile) {
          const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
          collected.push({ path: `${prefix}${entry.name}`, file });
        } else if (entry.isDirectory) {
          const reader = (entry as FileSystemDirectoryEntry).createReader();
          const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
          for (const child of children) {
            await readEntry(child, `${prefix}${entry.name}/`);
          }
        }
      };
      for (const entry of entries) {
        await readEntry(entry, "");
      }
    } else {
      // Fallback: flat file list
      for (const file of Array.from(e.dataTransfer.files)) {
        collected.push({ path: file.name, file });
      }
    }

    if (collected.length === 0) return;

    // Upload to workspace tmp folder
    setUploading(true);
    const tmpDir = `tmp/skill-import-${Date.now()}`;
    try {
      for (const { path, file } of collected) {
        const content = await file.arrayBuffer();
        const base64 = btoa(String.fromCharCode(...new Uint8Array(content)));
        await gw.request("workspace.files.upload", {
          workspaceId,
          path: `${tmpDir}/${path}`,
          contentBase64: base64,
          overwrite: true,
        });
      }
    } catch (err) {
      toast.error(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
      setUploading(false);
      return;
    }
    setUploading(false);

    const fileList = collected.map((f) => f.path).join(", ");
    const sessionKey = `agent:${agentId}:aa:${crypto.randomUUID()}`;
    const message = `I've uploaded ${collected.length} file(s) to your workspace for skill import.\n\nFiles: ${fileList}\nWorkspace path: ${tmpDir}/\n\nPlease import this skill using the skill-marketplace skill. Use skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to scan and install the skill from the workspace path above. If the skill's frontmatter doesn't include an emoji in metadata.openclaw.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;

    onStartImportChat({ key: sessionKey, message });
  }, [agentId, workspaceId, gw, onStartImportChat, handleUrlImport]);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length || !onStartImportChat || !workspaceId) return;

    const collected = Array.from(files).map((file) => ({
      path: file.webkitRelativePath || file.name,
      file,
    }));

    setUploading(true);
    const tmpDir = `tmp/skill-import-${Date.now()}`;
    try {
      for (const { path, file } of collected) {
        const content = await file.arrayBuffer();
        const base64 = btoa(String.fromCharCode(...new Uint8Array(content)));
        await gw.request("workspace.files.upload", {
          workspaceId,
          path: `${tmpDir}/${path}`,
          contentBase64: base64,
          overwrite: true,
        });
      }
    } catch (err) {
      toast.error(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
      setUploading(false);
      return;
    }
    setUploading(false);

    const fileList = collected.map((f) => f.path).join(", ");
    const sessionKey = `agent:${agentId}:aa:${crypto.randomUUID()}`;
    const message = `I've uploaded ${collected.length} file(s) to your workspace for skill import.\n\nFiles: ${fileList}\nWorkspace path: ${tmpDir}/\n\nPlease import this skill using the skill-marketplace skill. Use skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to scan and install the skill from the workspace path above. If the skill's frontmatter doesn't include an emoji in metadata.openclaw.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;

    onStartImportChat({ key: sessionKey, message });

    // Reset input so the same file can be re-selected
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [agentId, workspaceId, gw, onStartImportChat]);

  return (
    <div>
      {/* Sub-tab bar -- pill style */}
      <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background pt-1 -mt-1 pb-0 mb-6">
        {SKILLS_SUB_TABS.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setSubTab(tab.key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-full transition-colors whitespace-nowrap ${
              subTab === tab.key
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Skills sub-tab */}
      {subTab === "select" && (
        <div className="space-y-6">
          {/* Search + filter bar */}
          <div className="flex items-center gap-3 flex-wrap">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search skills..."
                className="w-full pl-9 pr-8 py-2 text-sm rounded-lg border border-border bg-background text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
              />
              {search && (
                <button onClick={() => setSearch("")} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex items-center rounded-lg border border-border bg-muted/30 p-0.5">
              {(["all", "force-loaded", "hinted", "discoverable"] as SkillFilter[]).map((f) => (
                <button
                  key={f}
                  onClick={() => setFilter(f)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-xl transition-colors ${
                    filter === f
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {FILTER_LABELS[f]}
                  {f !== "all" && <span className="ml-1 opacity-60">{tierCounts[f]}</span>}
                </button>
              ))}
            </div>
            {saving && <Loader2 className="w-4 h-4 text-muted-foreground animate-spin" />}
            <button
              onClick={() => { if (window.confirm("Reset skills to role defaults?")) resetToDefaults(); }}
              disabled={saving}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-border text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors disabled:opacity-50"
            >
              Reset
            </button>
          </div>

          {/* Unified skills list (flat, paginated) */}
          {filtered.length === 0 ? (
            <div className="text-sm text-muted-foreground py-8 text-center">
              {search ? `No skills match "${search}"` : "No skills to show"}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="bg-card rounded-xl border border-border divide-y divide-border/50">
                {pageItems.map((s) => {
                  // Tier-conditional actions shared by the ⋮ dropdown and the
                  // right-click menu. The hover cluster stays for mouse users;
                  // the menu finally gives these actions touch access.
                  const rowActions: RowAction[] = [];
                  if (s.tier === "force-loaded") {
                    rowActions.push({ key: "hint", label: "Demote to hinted", disabled: saving, onSelect: () => addHinted(s.name) });
                  } else {
                    rowActions.push({
                      key: "force",
                      label: s.tier === "hinted" ? "Promote to force-loaded" : "Force-load",
                      disabled: saving,
                      onSelect: () => addForceLoaded(s.name),
                    });
                  }
                  if (s.tier === "discoverable") {
                    rowActions.push({ key: "hint", label: "Add as hint", disabled: saving, onSelect: () => addHinted(s.name) });
                  } else {
                    rowActions.push({
                      key: "remove",
                      label: "Remove",
                      icon: X,
                      destructive: true,
                      disabled: saving,
                      separatorBefore: true,
                      onSelect: () => removeSkill(s.name),
                    });
                  }
                  return (
                  <RowActionsContextMenu
                    key={s.name}
                    items={rowActions}
                    onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
                  >
                  <div
                    onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; setPreview(s); }}
                    className="flex items-center gap-3 px-4 py-2.5 group cursor-pointer hover:bg-muted/30 transition-colors"
                  >
                    {s.emoji ? (
                      <span className="text-base w-6 text-center flex-shrink-0">{s.emoji}</span>
                    ) : (
                      <span className="w-6 flex-shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{s.name}</span>
                        <span
                          className={`text-xs px-1.5 py-0.5 rounded font-medium shrink-0 ${TIER_BADGE[s.tier]}`}
                          title={TIER_SUBTEXT[s.tier]}
                        >
                          {TIER_HEADING[s.tier]}
                        </span>
                      </div>
                      {s.description && (
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">{s.description}</p>
                      )}
                    </div>
                    {/* Management actions (don't trigger the preview) */}
                    <div
                      className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-all shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {s.tier === "force-loaded" && (
                        <>
                          <button
                            onClick={() => addHinted(s.name)}
                            disabled={saving}
                            className="px-2 py-1 text-xs rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted/50"
                            title="Demote to hinted"
                          >
                            Hint
                          </button>
                          <button
                            onClick={() => removeSkill(s.name)}
                            disabled={saving}
                            className="p-1 rounded-xl text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                            title="Remove"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      {s.tier === "hinted" && (
                        <>
                          <button
                            onClick={() => addForceLoaded(s.name)}
                            disabled={saving}
                            className="px-2 py-1 text-xs rounded-xl text-muted-foreground hover:text-primary hover:bg-primary/10"
                            title="Promote to force-loaded"
                          >
                            Force
                          </button>
                          <button
                            onClick={() => removeSkill(s.name)}
                            disabled={saving}
                            className="p-1 rounded-xl text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                            title="Remove"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      {s.tier === "discoverable" && (
                        <>
                          <button
                            onClick={() => addForceLoaded(s.name)}
                            disabled={saving}
                            className="px-2 py-1 text-xs rounded-xl text-muted-foreground hover:text-primary hover:bg-primary/10"
                            title="Force-load"
                          >
                            Force
                          </button>
                          <button
                            onClick={() => addHinted(s.name)}
                            disabled={saving}
                            className="px-2 py-1 text-xs rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted/50"
                            title="Add as hint"
                          >
                            Hint
                          </button>
                        </>
                      )}
                      <RowActionsDropdown items={rowActions} ariaLabel={`Actions for ${s.name}`} />
                    </div>
                  </div>
                  </RowActionsContextMenu>
                  );
                })}
              </div>

              {filtered.length > SKILLS_PAGE_SIZE && (
                <div className="flex items-center justify-between text-sm text-muted-foreground">
                  <span>
                    {safePage * SKILLS_PAGE_SIZE + 1}–{Math.min((safePage + 1) * SKILLS_PAGE_SIZE, filtered.length)} of{" "}
                    {filtered.length}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                      disabled={safePage === 0}
                      className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
                    >
                      <ChevronLeft className="w-4 h-4" /> Prev
                    </button>
                    <span className="px-2 tabular-nums">{safePage + 1} / {pageCount}</span>
                    <button
                      onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                      disabled={safePage >= pageCount - 1}
                      className="flex items-center gap-1 h-8 px-2 rounded-lg border border-border hover:bg-muted transition-colors disabled:opacity-40"
                    >
                      Next <ChevronRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <SkillPreviewModal
            skill={preview}
            workspaceDir=""
            agentId={agentId}
            onClose={() => setPreview(null)}
          />
        </div>
      )}

      {/* Strengths sub-tab */}
      {subTab === "strengths" && (
        <div className="space-y-4 max-w-2xl">
          {agentProfile ? (
            <>
              <div>
                <h3 className="text-sm font-medium text-foreground mb-1.5">Agent strengths</h3>
                <p className="text-xs text-muted-foreground mb-3">
                  Describe what this agent is best at and what to avoid assigning to it. The coordinator reads this to decide which agent gets each task.
                </p>
                <textarea
                  value={strengths}
                  onChange={(e) => { setStrengths(e.target.value); setStrengthsDirty(true); }}
                  rows={6}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground resize-y placeholder:text-muted-foreground"
                  placeholder="e.g. Writing, reviewing, and refactoring code. Test creation, debugging, and architecture decisions. Avoid document writing and visual design tasks."
                />
                <div className="flex items-center gap-3 mt-2">
                  {strengthsDirty && (
                    <button
                      onClick={saveStrengths}
                      disabled={savingStrengths}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
                    >
                      {savingStrengths ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                      Save
                    </button>
                  )}
                </div>
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground py-8 text-center">
              No profile available for this agent.
            </p>
          )}
        </div>
      )}

      {/* Import sub-tab */}
      {subTab === "import" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-sm font-medium text-foreground mb-1.5">Import a skill</h3>
            <p className="text-xs text-muted-foreground mb-4">
              Drop a SKILL.md file or skill folder below. The agent will open a chat session, scan the skill for security issues, and install it if it passes review.
            </p>
          </div>

          {onStartImportChat && workspaceId ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileSelect}
              />
              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                onClick={() => !uploading && fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-12 text-center transition-colors cursor-pointer ${
                  uploading
                    ? "border-muted-foreground/40 bg-muted/10 text-muted-foreground cursor-wait"
                    : dragOver
                      ? "border-primary bg-primary/5 text-primary"
                      : "border-muted-foreground/20 text-muted-foreground hover:border-muted-foreground/40"
                }`}
              >
                {uploading ? (
                  <>
                    <Loader2 className="w-8 h-8 mx-auto mb-3 animate-spin" />
                    <p className="text-sm font-medium">Uploading to workspace...</p>
                  </>
                ) : (
                  <>
                    <Upload className="w-8 h-8 mx-auto mb-3" />
                    <p className="text-sm font-medium">Drop a skill file, folder, or URL here</p>
                    <p className="text-xs mt-1.5 max-w-sm mx-auto">
                      Files are uploaded to the agent's workspace. URLs are fetched by the agent. Both are reviewed before install.
                    </p>
                    <p className="text-xs mt-2 text-primary font-medium">Click to browse files</p>
                  </>
                )}
              </div>

              {/* URL input */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Link className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <input
                    type="url"
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && urlInput.trim() && /^https?:\/\//i.test(urlInput.trim())) {
                        handleUrlImport(urlInput.trim());
                        setUrlInput("");
                      }
                    }}
                    placeholder="Or paste a skill URL (GitHub, raw file, etc.)"
                    className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-border bg-background text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
                  />
                </div>
                <button
                  onClick={() => {
                    const trimmed = urlInput.trim();
                    if (trimmed && /^https?:\/\//i.test(trimmed)) {
                      handleUrlImport(trimmed);
                      setUrlInput("");
                    }
                  }}
                  disabled={!urlInput.trim() || !/^https?:\/\//i.test(urlInput.trim())}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Import
                </button>
              </div>
            </>
          ) : (
            <div className="text-sm text-muted-foreground py-8 text-center">
              {!workspaceId ? "No workspace found for this agent. Import requires a workspace." : "Import is not available for this agent."}
            </div>
          )}

          <div className="bg-muted/30 rounded-lg border border-border p-4">
            <h4 className="text-xs font-medium text-foreground mb-2">Tips</h4>
            <ul className="text-xs text-muted-foreground space-y-1.5">
              <li>Skills from external sources are often not well organised. Consider pasting them into a chat first to have the agent review and restructure before importing.</li>
              <li>The security scanner checks for prompt injection, credential exfiltration, invisible unicode, and excessive permissions.</li>
              <li>Imported skills go into the agent's workspace skills directory and can be managed from the Skills sub-tab.</li>
            </ul>
          </div>
        </div>
      )}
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

function AgentChatsPage({ agentId, agentName, namedWorkspaceId, pendingSession, onPendingConsumed, recentChatsLimit = 4 }: {
  agentId: string;
  agentName: string;
  namedWorkspaceId?: string;
  pendingSession?: PendingSession | null;
  onPendingConsumed?: () => void;
  recentChatsLimit?: number;
}) {
  const gw = useContext(GatewayContext);
  const isMobile = useIsMobile();
  const [searchParams] = useSearchParams();
  const [allSessions, setAllSessions] = useState<SessionRowData[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined);
  const [activeMessages, setActiveMessages] = useState<SessionMessage[] | undefined>(undefined);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [chatNonce, setChatNonce] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [autoSendMessage, setAutoSendMessage] = useState<string | undefined>(undefined);

  // Auto-open session from URL query param.
  //
  // Re-read the param every render so that clicking a session link from
  // INSIDE this component (sidebar, task modal, anywhere that navigates
  // to ?session=X) opens the new key. Previously the param was captured
  // once at mount into a ref and consumed on first fire, so any
  // subsequent navigation to a different session key was ignored -- the
  // user landed on the URL but the chat surface stayed on whatever was
  // already open (or empty).
  //
  // handleOpenSession is no-op when key === activeKey, so re-firing on
  // every render or unrelated gw.status flip is cheap.
  const sessionFromUrl = searchParams.get("session");
  useEffect(() => {
    if (!sessionFromUrl || gw.status !== "connected") return;
    void handleOpenSession(sessionFromUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionFromUrl, gw.status]);

  // Handle pending skill-import session from SkillsTab drag-drop.
  // onPendingConsumed is fired imperatively as a one-shot side effect; we
  // only re-run when a new pendingSession arrives, not when the parent
  // re-renders its callback identity.
  useEffect(() => {
    if (!pendingSession) return;
    setActiveKey(pendingSession.key);
    setActiveMessages(undefined);
    setAutoSendMessage(pendingSession.message);
    setChatNonce((n) => n + 1);
    onPendingConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSession]);

  // Fetch recent sessions from session index (capped at 20)
  useEffect(() => {
    if (!agentId || gw.status !== "connected") {
      setSessionsLoading(false);
      return;
    }
    setSessionsLoading(true);
    gw.request("session_index.list", {
      agentId,
      limit: 20,
      orderBy: "updatedAt",
      order: "desc",
    }).then((res) => {
      if (res.ok && res.payload) {
        const rows = ((res.payload as { sessions?: unknown[] }).sessions ?? []) as Array<{
          sessionKey: string; title: string | null; kind: string | null;
          model: string | null; lastText: string | null; updatedAt: string;
        }>;
        setAllSessions(rows.map((r) => ({
          key: r.sessionKey,
          kind: r.kind ?? "direct",
          label: r.title ?? undefined,
          lastMessagePreview: r.lastText ?? undefined,
          updatedAt: r.updatedAt ? new Date(r.updatedAt).getTime() : null,
          model: r.model ?? undefined,
        })));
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

  const searchSessions = useMemo<SessionRowData[]>(() => {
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
      } as SessionRowData));
  }, [search, searchResults]);

  const handleOpenSession = async (key: string) => {
    if (key === activeKey) return;
    setLoadingHistory(true);
    // This fetch GATES the spinner the user stares at. Use the indexed,
    // paginated RPC to fetch only the latest page (O(page) read via the
    // byte-offset index) for instant first paint. Fall back to chat.history if
    // chat.history.page isn't available (e.g. plugin not yet deployed) so the
    // open never breaks. useChatSync then polls chat.history for the
    // authoritative recent set + run status, and load-older pages back further.
    const openT0 = Date.now();
    try {
      let res = await gw.request("chat.history.page", { sessionKey: key, limit: 80 });
      if (!res.ok) res = await gw.request("chat.history", { sessionKey: key, limit: 500 });
      const openMs = Date.now() - openT0;
      const raw = (res.ok && res.payload)
        ? ((res.payload as { messages?: unknown[] }).messages ?? [])
        : [];
      if (chatDebug.enabled) {
        let bytes = 0;
        try { bytes = JSON.stringify(res.payload).length; } catch { /* ignore */ }
        chatDebug.log("perf", "open:history", { sessionKey: key, data: { roundTripMs: openMs, msgCount: raw.length, bytes } },
          `${openMs}ms · ${raw.length} msgs · ${Math.round(bytes / 1024)}KB (spinner-gating, indexed page)`);
      }
      const messages: SessionMessage[] = [];
      for (const msg of raw as Array<{ role?: string; content?: unknown; text?: string; timestamp?: string | number; createdAt?: string | number; created_at?: string | number }>) {
        const meta = extractSeedMeta(msg as Record<string, unknown>);
        // Include compaction boundary markers (role "system") so the divider
        // seeds on the first paint instead of flicking in on the later fetch.
        if (msg.role !== "user" && msg.role !== "assistant" && !meta.compaction) continue;
        const content = meta.compaction
          ? ""
          : Array.isArray(msg.content) && msg.content.length > 0
            ? msg.content
            : typeof msg.content === "string" && msg.content
              ? msg.content
              : typeof msg.text === "string" && msg.text
                ? msg.text
                : null;
        if (content == null) continue;
        // Carry transcript seq / model / usage / compaction / timestamp through
        // the seed so the first paint keys + footers + dividers identically to
        // useChatSync's force-fetch -- otherwise the seed paints positional ids
        // with no model footer and the fetch remounts the whole list (jitter).
        const rawTs = msg.timestamp ?? msg.createdAt ?? msg.created_at;
        messages.push({
          role: msg.role as SessionMessage["role"],
          content: content as SessionMessage["content"],
          createdAt: rawTs ? new Date(rawTs) : undefined,
          id: meta.messageId,
          transcriptSeqs: meta.transcriptSeqs,
          model: meta.model,
          usage: meta.usage,
          compaction: meta.compaction,
        });
      }
      setActiveKey(key);
      setActiveMessages(messages);
      setAutoSendMessage(undefined);
      setSidebarOpen(false);
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleNewChat = () => {
    setActiveKey(undefined);
    setActiveMessages(undefined);
    setAutoSendMessage(undefined);
    setChatNonce((n) => n + 1);
  };

  const runtimeKey = activeKey ?? `new:${agentId}:${chatNonce}`;

  const filtered = search ? searchSessions : allSessions;
  const listLoading = search ? searchLoading : sessionsLoading;

  // Welcome message: show recent chats when no session is active
  const welcomeMessage = !activeKey && allSessions.length > 0 ? (
    <div className="flex flex-col items-center justify-center h-full px-4">
      <div className="w-full max-w-md">
        <div className="text-xs font-medium text-muted-foreground mb-2">Recent chats</div>
        <div className="bg-card rounded-xl border border-border divide-y divide-border">
          {allSessions.slice(0, recentChatsLimit).map((s) => (
            <SessionRow
              key={s.key}
              session={s}
              onClick={() => void handleOpenSession(s.key)}
              compact
            />
          ))}
        </div>
      </div>
    </div>
  ) : undefined;

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full overflow-hidden relative">
      {/* Backdrop */}
      {sidebarOpen && (
        <div className="absolute inset-0 bg-black/40 z-20" onClick={() => setSidebarOpen(false)} />
      )}
      {/* Sessions sidebar -- collapsible, absolute overlay on mobile */}
      <div
        className={`absolute top-0 left-0 h-full z-30 bg-background border-r border-border flex flex-col overflow-hidden transition-[width] duration-200 min-w-0 ${
          sidebarOpen ? (isMobile ? "w-[80vw]" : "w-72") : "w-0 border-r-0"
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
                  className="w-full bg-muted rounded-xl pl-6 pr-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
              <button
                onClick={handleNewChat}
                className="shrink-0 p-1.5 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                title="New chat"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setSidebarOpen(false)}
                className="shrink-0 p-1 rounded-xl text-muted-foreground hover:text-foreground transition-colors"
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
                        className={`w-full text-left px-2 py-2 rounded-xl transition-colors ${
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
        ) : null}
      </div>
      {/* Chat area */}
      <div className="flex-1 min-w-0 relative overflow-hidden">
        {!sidebarOpen && (
          <button
            onClick={() => setSidebarOpen(true)}
            className="absolute top-2 left-2 z-10 p-1.5 rounded-xl bg-muted/80 text-muted-foreground hover:text-foreground transition-colors"
            title="Show chat history"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
        )}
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
          autoSendMessage={autoSendMessage}
          namedWorkspaceId={namedWorkspaceId}
          onNewChat={handleNewChat}
          welcomeMessage={welcomeMessage}
          historyLoading={loadingHistory}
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
  sessions: SessionRowData[];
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
// Info tab (file tabs + editor) -- uses workspace.files.* directly
// ---------------------------------------------------------------------------

function InfoTab({ workspaceId, initialSubTab, onSubTabChange }: { workspaceId: string | undefined; initialSubTab?: string; onSubTabChange?: (tab: string) => void }) {
  const api = useJobsApi();
  const [activeTab, setActiveTabState] = useState<string>(() => {
    if (initialSubTab) {
      const match = FILE_TABS.find((t) => t.key.toLowerCase() === initialSubTab.toLowerCase() || t.label.toLowerCase() === initialSubTab.toLowerCase());
      if (match) return match.key;
    }
    return FILE_TABS[0].key;
  });
  const setActiveTab = useCallback((key: string) => {
    setActiveTabState(key);
    const tab = FILE_TABS.find((t) => t.key === key);
    onSubTabChange?.(tab?.label.toLowerCase() ?? key);
  }, [onSubTabChange]);
  const [fileContents, setFileContents] = useState<Record<string, string | null>>({});
  const [loadingFiles, setLoadingFiles] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editWarning, setEditWarning] = useState(false);

  // Load all tab files via workspace.files.download
  useEffect(() => {
    if (!workspaceId) { setLoadingFiles(false); return; }
    let cancelled = false;
    setLoadingFiles(true);

    Promise.all(
      FILE_TABS.map(async (tab) => {
        try {
          const result = await api.downloadNamedWorkspaceFile(workspaceId, tab.key);
          const bytes = Uint8Array.from(atob(result.contentBase64), (c) => c.charCodeAt(0));
          const text = new TextDecoder().decode(bytes);
          return [tab.key, text] as const;
        } catch {
          return [tab.key, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setFileContents(Object.fromEntries(entries));
      setLoadingFiles(false);
    });

    return () => { cancelled = true; };
  }, [workspaceId, api]);

  const activeContent = fileContents[activeTab];
  const fileMissing = activeContent === null || activeContent === undefined;

  const activeTabDef = FILE_TABS.find((t) => t.key === activeTab);

  const handleEdit = () => {
    if (activeTabDef && !activeTabDef.safeEdit) {
      setEditWarning(true);
      return;
    }
    startEditing();
  };

  const startEditing = () => {
    setEditWarning(false);
    setDraft(activeContent ?? "");
    setEditing(true);
    setSaveError(null);
  };

  const handleCancel = useCallback(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, []);

  const handleSave = async () => {
    if (!workspaceId) return;
    setSaving(true);
    setSaveError(null);
    try {
      const contentBase64 = btoa(unescape(encodeURIComponent(draft)));
      await api.uploadNamedWorkspaceFile(workspaceId, activeTab, contentBase64, true);
      setFileContents((prev) => ({ ...prev, [activeTab]: draft }));
      setEditing(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTabChange = (tab: string) => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
    setActiveTab(tab);
  };

  return (
    <div>
      {/* Sub-tab bar -- pill style to distinguish from primary tabs */}
      <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background pt-1 -mt-1 pb-0 mb-6">
        {FILE_TABS.map((tab) => (
          <button
            key={tab.key}
            onClick={() => handleTabChange(tab.key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-full transition-colors whitespace-nowrap ${
              activeTab === tab.key
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            {tab.label}
          </button>
        ))}

        <div className="ml-auto">
          <button
            onClick={handleEdit}
            disabled={loadingFiles || fileMissing}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
          >
            <Pencil className="w-4 h-4" /> Edit
          </button>
        </div>
      </div>

      <FilePane
        file={fileContents[activeTab] !== undefined
          ? { name: activeTab, missing: fileContents[activeTab] === null, content: fileContents[activeTab] ?? undefined }
          : undefined}
        loading={loadingFiles}
      />

      {editWarning && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setEditWarning(false)}>
          <div className="bg-card border border-border rounded-xl p-6 max-w-md mx-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle className="w-5 h-5 text-[hsl(var(--status-warn))]" />
              <h3 className="text-sm font-semibold">Edit with care</h3>
            </div>
            <p className="text-sm text-muted-foreground mb-4">
              This file controls how the agent operates. Incorrect changes may break its behaviour. Only edit if you know what you are doing.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setEditWarning(false)}
                className="px-3 py-1.5 text-sm rounded-lg text-muted-foreground hover:text-foreground transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={startEditing}
                className="px-3 py-1.5 text-sm rounded-lg bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] hover:bg-[hsl(var(--status-warn)/0.12)] transition-colors"
              >
                Edit anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <FullscreenMdEditor
          fileName={activeTab}
          value={draft}
          onChange={setDraft}
          onSave={handleSave}
          onCancel={handleCancel}
          saving={saving}
          saveError={saveError}
        />
      )}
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
  gw: GatewayClient;
  size?: "md" | "lg";
}) {
  const sizeClasses = size === "lg"
    ? { box: "w-[136px] h-[136px] rounded-lg", text: "text-8xl leading-none", icon: "w-7 h-7" }
    : { box: "w-16 h-16 rounded-lg", text: "text-4xl leading-none", icon: "w-5 h-5" };
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [cropFile, setCropFile] = useState<File | null>(null);

  const handleFileSelect = useCallback((file: File) => {
    if (!file.type.startsWith("image/") || !gw) return;
    setCropFile(file);
  }, [gw]);

  const handleCropConfirm = useCallback(async (dataUrl: string) => {
    setCropFile(null);
    if (!gw) return;
    setUploading(true);
    try {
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
          if (f) handleFileSelect(f);
          e.target.value = "";
        }}
      />
      <div
        className="relative group cursor-pointer shrink-0"
        onClick={() => inputRef.current?.click()}
      >
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt="Avatar"
            onError={handleAvatarError({ id: agentId, name: fallback })}
            className={`${sizeClasses.box} object-cover`}
          />
        ) : (
          <div className={`${sizeClasses.box} ${color} flex items-center justify-center ${sizeClasses.text} font-bold text-foreground/60`}>
            {emoji || fallback}
          </div>
        )}
        <div className="absolute inset-0 rounded-lg bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
          {uploading ? (
            <Loader2 className={`${sizeClasses.icon} text-white animate-spin`} />
          ) : (
            <Camera className={`${sizeClasses.icon} text-white`} />
          )}
        </div>
      </div>
      <AvatarCropDialog
        file={cropFile}
        onConfirm={handleCropConfirm}
        onCancel={() => setCropFile(null)}
      />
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
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setOpen(false);
      setShowCreate(false);
      onNewGroupNameChange("");
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open, onNewGroupNameChange]);

  // Track button position so the portal stays anchored on scroll/resize
  useEffect(() => {
    if (!open || !btnRef.current) return;
    const update = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 4, left: r.left });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        ref={btnRef}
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

      {open && pos && createPortal(
        <div
          ref={popRef}
          style={{ position: "fixed", top: pos.top, left: pos.left }}
          className="z-50 w-52 rounded-lg border border-border bg-popover shadow-lg"
        >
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
        </div>,
        document.body
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent tags editor
// ---------------------------------------------------------------------------

function AgentTagsEditor({
  currentTags,
  allTags,
  saving,
  onAdd,
  onRemove,
}: {
  currentTags: string[];
  allTags: { tag: string; agentCount: number }[];
  saving: boolean;
  onAdd: (tag: string) => void;
  onRemove: (tag: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newTag, setNewTag] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setOpen(false);
      setShowCreate(false);
      setNewTag("");
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  // Track button position so the portal stays anchored on scroll/resize
  useEffect(() => {
    if (!open || !btnRef.current) return;
    const update = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 4, left: r.left });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  const handleCreateAndAdd = () => {
    const trimmed = newTag.trim();
    if (!trimmed) return;
    onAdd(trimmed);
    setNewTag("");
    setShowCreate(false);
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5" ref={ref}>
      {/* Current tag pills */}
      {currentTags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
        >
          {tag}
          <button
            type="button"
            onClick={() => onRemove(tag)}
            disabled={saving}
            className="hover:text-destructive transition-colors disabled:opacity-50"
          >
            <X className="w-3 h-3" />
          </button>
        </span>
      ))}

      {/* Add button + dropdown */}
      <div className="relative">
        <button
          ref={btnRef}
          type="button"
          onClick={() => setOpen(!open)}
          disabled={saving}
          className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
          Tag
        </button>

        {open && pos && createPortal(
          <div
            ref={popRef}
            style={{ position: "fixed", top: pos.top, left: pos.left }}
            className="z-50 w-52 rounded-lg border border-border bg-popover shadow-lg"
          >
            <div className="py-1 max-h-48 overflow-auto">
              {allTags.length === 0 && (
                <p className="px-3 py-2 text-xs text-muted-foreground">No tags yet</p>
              )}
              {allTags.map((t) => {
                const isSelected = currentTags.includes(t.tag);
                return (
                  <button
                    key={t.tag}
                    type="button"
                    onClick={() => (isSelected ? onRemove(t.tag) : onAdd(t.tag))}
                    className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs transition-colors ${
                      isSelected ? "text-primary bg-primary/5" : "text-foreground hover:bg-accent/50"
                    }`}
                  >
                    <span className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                      isSelected ? "bg-primary border-primary" : "border-border"
                    }`}>
                      {isSelected && <Check className="w-2.5 h-2.5 text-primary-foreground" />}
                    </span>
                    <span className="truncate">{t.tag}</span>
                    <span className="text-[10px] text-muted-foreground/50 ml-auto tabular-nums">{t.agentCount}</span>
                  </button>
                );
              })}
            </div>
            <div className="border-t border-border p-2">
              {!showCreate ? (
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="w-full flex items-center gap-1.5 px-1 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors rounded"
                >
                  <Plus className="w-3 h-3" />
                  New tag
                </button>
              ) : (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && newTag.trim()) handleCreateAndAdd();
                      if (e.key === "Escape") { setShowCreate(false); setNewTag(""); }
                    }}
                    placeholder="Tag name"
                    className="flex-1 text-xs bg-transparent border border-border rounded px-2 py-1 text-foreground outline-none focus:ring-1 focus:ring-ring"
                    autoFocus
                    disabled={saving}
                  />
                  <button
                    type="button"
                    onClick={handleCreateAndAdd}
                    disabled={saving || !newTag.trim()}
                    className="p-1 text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                  >
                    {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
      </div>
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
