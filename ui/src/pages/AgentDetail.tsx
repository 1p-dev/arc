import { Link as RouterLink, useParams, useNavigate, useSearchParams } from "react-router-dom";
import { Pencil, X, Loader2, Check, ChevronLeft, ChevronRight, Clock, FolderOpen, FolderPlus, Camera, Upload, Plus, Search, Shield, Save, Trash2, AlertTriangle, Link } from "lucide-react";
import { useContext, useState, useCallback, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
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
import { findAgentRule, isAutoPick, listRefModels, useRoutingApi, withAgentRule } from "@/gateway/routing";
import { AutoPickToggle } from "@/components/settings/AutoPickToggle";
import { useAgentsMonitor, useAgentFiles, useConnectedModels, updateAgent, deleteAgent, getSkillDefaults, saveSkillsConfig, useAgentTags, useAllTags, setAgentTagsRpc, useScopedAgentSkillList, useSkillList } from "@/monitors/hooks";
import type { SkillsConfig } from "@/monitors/hooks";
import type { SkillEntry } from "@/monitors/skills";
import { isNanoSkill } from "@/monitors/skills";
import SkillPreviewModal from "@/components/skills/SkillPreviewModal";
import UnresolvedSkillsNotice from "@/components/skills/UnresolvedSkillsNotice";
import { agentsMonitor } from "@/monitors/instances";
import type { AgentEntry, AgentProfile, AgentsState } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import { useGatewayStatus } from "@/gateway/hooks";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { ImportedProfileRefresh } from "@/components/agents/ImportedProfileRefresh";
import type { ChatKickoffState } from "@/lib/chatKickoff";
import { useSession } from "@/contexts/SessionContext";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import { useJobsApi, type NamedWorkspace, type NamedWorkspaceDetail, type Task } from "@/gateway/jobsApi";
import { useDevMode } from "@/contexts/DevModeContext";
import { PromptTab } from "@/components/PromptTab";
import { usePromptConfig } from "@/monitors/hooks";
import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";
import { AgentMemoryAccess } from "@/components/agent-memory/AgentMemoryAccess";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { handleAvatarError, resolveAvatarRef } from "@/lib/agentAvatar";
import { agentCardPath } from "@/lib/agentCard";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { canManageAgentProjects, isSystemAgentTag } from "@/lib/agent-project-policy";
import { PROJECT_MANAGE_SKILLS_ROUTE } from "@/lib/project-routes";
import { AgentChatButton } from "@/components/AgentChatButton";
import { agentDetailAccess, agentPermissionSurface, isRemoteAgent, remoteAgentControlPolicy } from "@/lib/agent-detail-policy";
import { AgentPermissionsTab } from "@/components/permissions/AgentPermissionsTab";
import { PermissionModeIcon } from "@/components/permissions/PermissionModeBadge";
import { useAgentPermissions } from "@/components/permissions/useAgentPermissions";
import {
  ADVANCED_SUB_TABS,
  advancedSubTabPath,
  type AdvancedSubTab,
} from "./agents/agent-advanced-tabs";
import { useAgentPageTabs } from "./agents/use-agent-page-tabs";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";

// -- File tabs we show in the Info view ----------------------------------------

// No USER.md: what agents know about the operator is the notes on the
// operator's contact card, which every agent reads (operator, 2026-09-23: "we
// also need to remove 'user' from the agents page"). The Info tab links there.
const FILE_TABS = [
  { key: "ROLE.md", label: "Role", safeEdit: true },
  { key: "AGENTS.md", label: "Agents", safeEdit: false },
] as const;

// -- Top-level tabs ------------------------------------------------------------

// Figma labels are mostly singular ("Task"); the settings tab reads "Advanced".
// Matches the Agent Detail frame the operator screenshotted. No Chat tab: the
// agent's chats live in the (agent-scoped) sidebar and on the chat surface —
// old /agents/<id>/chat links are redirected there (see the effect below).
const BASE_TABS = ["Info", "Skills", "Workspace", "Task", "Projects", "Advanced"] as const;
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
  const {
    data: agentsState,
    loading: agentsLoading,
    error: agentsError,
  } = useAgentsMonitor();
  const agent = agentsState?.agents.find((entry) => entry.id === agentId) ?? null;

  if (agentsError && !agentsState) {
    return (
      <PageShell>
        <div
          role="status"
          className="flex items-center justify-center gap-2 py-12 text-sm text-destructive"
        >
          <AlertTriangle aria-hidden="true" className="h-4 w-4" />
          Could not load this agent: {agentsError}
        </div>
      </PageShell>
    );
  }

  if (agentsLoading || !agentsState) {
    return (
      <PageShell>
        <div
          role="status"
          className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
          Loading agent...
        </div>
      </PageShell>
    );
  }

  if (!agentId || !agent) {
    return (
      <PageShell>
        <section className="mx-auto flex max-w-md flex-col items-center gap-3 py-16 text-center">
          <AlertTriangle aria-hidden="true" className="h-8 w-8 text-muted-foreground/50" />
          <div className="space-y-1">
            <h1 className="text-xl font-semibold text-foreground">Agent not found</h1>
            <p className="text-sm text-muted-foreground">
              This agent does not exist or has been deleted.
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate("/agents")}
            className="mt-2 inline-flex h-10 items-center gap-2 rounded-lg border border-border px-4 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <ChevronLeft aria-hidden="true" className="h-4 w-4" />
            Back to agents
          </button>
        </section>
      </PageShell>
    );
  }

  return (
    <AgentDetailContent
      key={agentId}
      agentId={agentId}
      agent={agent}
      agentsState={agentsState}
    />
  );
}

function AgentDetailContent({
  agentId,
  agent,
  agentsState,
}: {
  agentId: string;
  agent: AgentEntry;
  agentsState: AgentsState;
}) {
  const detailAccess = agentDetailAccess(agentId);
  const isEngram = detailAccess.reserved;
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { status: gwStatus } = useGatewayStatus();
  const agents = agentsState.agents;
  const agentIndex = agents.findIndex((a) => a.id === agentId);
  const { files } = useAgentFiles(agentId);
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels();
  const routingApi = useRoutingApi();
  const api = useJobsApi();
  const { devMode } = useDevMode();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    scopeProjectId,
    selectedProject,
  } = useProject();
  const { setSelectedAgentId } = useSession();
  const projectsTabAvailable =
    !isEngram && canManageAgentProjects(agentId, agent.tags ?? []);
  // Viewing an agent scopes the sidebar to it — recent chats, pinned, and the
  // New-chat target all follow, same as picking it in the sidebar's scope
  // switcher. The Sidebar reads this route as immediate intent while the lazy
  // page loads; this authoritative update persists it only after the agent
  // resolves, so a mistyped URL never becomes shared state.
  useEffect(() => {
    if (detailAccess.showChat && agent?.id) setSelectedAgentId(agent.id);
  }, [agent?.id, detailAccess.showChat, setSelectedAgentId]);
  // An agent shared by another installation keeps Info and Projects and loses
  // the tabs whose whole content is a control its host owns. Filtered here
  // rather than returned as a fixed list, so the project gate above still
  // decides whether Projects appears at all.
  const remoteControls = useMemo(() => remoteAgentControlPolicy(agent), [agent]);
  const agentTabs = useMemo<AgentTab[]>(() => {
    if (detailAccess.topTabs) return [...detailAccess.topTabs] as AgentTab[];
    const tabs = (devMode ? [...BASE_TABS, ...DEV_TABS] : [...BASE_TABS])
      .filter((tab) => (projectsEnabled && projectsTabAvailable) || tab !== "Projects")
      .filter((tab) => !remoteControls.hiddenTabs.includes(tab));
    if (agentId === "passthrough") return tabs.filter((t) => t !== "Skills");
    return tabs;
  }, [detailAccess.topTabs, devMode, agentId, projectsEnabled, projectsTabAvailable, remoteControls.hiddenTabs]);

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

  // The URL's tab and Advanced sub-tab win once the tabs are known: a deep link
  // opened before the roster describes the agent sees only Info at first.
  const { topTab, setTopTabState, advancedSubTab, setAdvancedSubTabState } = useAgentPageTabs<AgentTab>({
    urlTab,
    urlSubTab,
    tabs: agentTabs,
    fallback: "Info",
    reserved: isEngram ? { tab: "Advanced" } : null,
  });
  const displayTopTab: AgentTab = isEngram ? "Advanced" : topTab;
  // The Chat tab is gone: old /agents/<id>/chat links (and the older
  // ?tab=Chats&session=<key> deep links) land on the chat surface instead,
  // opening the named session when one is carried.
  useEffect(() => {
    if (isEngram) return;
    if (!urlTab || !/^chats?$/i.test(urlTab)) return;
    const sessionParam = searchParams.get("session");
    if (sessionParam) {
      navigate(`/chat/${sessionParam.split(":").join("/")}`, { replace: true });
    } else if (agentId) {
      navigate(`/chat/${agentId}`, { replace: true });
    }
  }, [isEngram, urlTab, searchParams, navigate, agentId]);
  const setTopTab = useCallback((tab: AgentTab) => {
    if (isEngram && tab !== "Advanced") return;
    setTopTabState(tab);
    const base = `/agents/${agentId}`;
    if (tab === "Info") navigate(base, { replace: true });
    else navigate(`${base}/${tab.toLowerCase()}`, { replace: true });
  }, [isEngram, navigate, agentId]);
  useEffect(() => {
    if (!isEngram || !agentId) return;
    if (urlTab?.toLowerCase() === "advanced" && !urlSubTab) return;
    navigate(`/agents/${agentId}/advanced`, { replace: true });
  }, [agentId, isEngram, navigate, urlSubTab, urlTab]);
  useEffect(() => {
    if (isEngram) return;
    if (topTab !== "Projects" || (projectsEnabled && projectsTabAvailable)) return;
    setTopTabState("Info");
    navigate(`/agents/${agentId}`, { replace: true });
  }, [agentId, isEngram, navigate, projectsEnabled, projectsTabAvailable, topTab]);
  // Permissions is the first sub-tab and the default at the bare /advanced
  // path; Engram has Models only (agents/agent-advanced-tabs.ts).
  const displayAdvancedSubTab: AdvancedSubTab = isEngram ? "models" : advancedSubTab;
  const setAdvancedSubTab = useCallback((tab: AdvancedSubTab) => {
    if (isEngram && tab !== "models") return;
    setAdvancedSubTabState(tab);
    navigate(advancedSubTabPath(agentId, tab, isEngram), { replace: true });
  }, [isEngram, navigate, agentId]);
  // What the agent may run: read only while Advanced is open, and only for an
  // agent the modes govern. Lifted here so the sub-tab pill shows the same mode
  // as the tab.
  const permissionSurface = agentPermissionSurface(agent);
  const permissions = useAgentPermissions(
    agentId,
    !isEngram && displayTopTab === "Advanced" && permissionSurface === "modes",
  );
  const handleSubTabChange = useCallback((subtab: string) => {
    navigate(`/agents/${agentId}/${displayTopTab.toLowerCase()}/${subtab}`, { replace: true });
  }, [navigate, agentId, displayTopTab]);

  // Hide the Prompt sub-tab entirely for passthrough agents (mode: "none")
  // -- there's nothing to inspect when the base prompt is stripped.
  const { config: agentPromptConfig } = usePromptConfig(agentId);
  const showPromptSubTab = !isEngram && agentPromptConfig?.basePrompt.mode !== "none";
  const [modelSaving, setModelSaving] = useState(false);
  const [modelListLoading, setModelListLoading] = useState(true);
  const serverModelList = useRef<string[]>([]);
  const [agentModelList, setAgentModelList] = useState<string[]>([]);
  // Whether this agent's route is an Auto pick, as saved and as edited.
  const serverAgentAuto = useRef(false);
  const [agentAuto, setAgentAuto] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameSaving, setNameSaving] = useState(false);

  // Agent tags
  const { tags: agentTagsList, refetch: refetchAgentTags } = useAgentTags(agentId);
  const { tags: allTagsList, refetch: refetchAllTags } = useAllTags();
  const [tagsSaving, setTagsSaving] = useState(false);

  // Skill-import chat (from drag-drop / URL import on the Skills tab): opens
  // the minted session on the main chat surface, with the import prompt
  // auto-sent via Index's kickoff mechanism (see chatKickoff.ts).
  const handleStartImportChat = useCallback((pending: PendingSession) => {
    const state: ChatKickoffState = { kickoff: { text: pending.message } };
    navigate(`/chat/${pending.key.split(":").join("/")}`, { state });
  }, [navigate]);

  // Delete agent
  const [deleteStep, setDeleteStep] = useState<0 | 1 | 2>(0); // 0=none, 1=first warning, 2=final confirm
  const [deleteMovingFiles, setDeleteMovingFiles] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const handleRemoveTag = useCallback(async (tagToRemove: string) => {
    if (isEngram || !agentId || tagsSaving) return;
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
  }, [isEngram, agentId, tagsSaving, agentTagsList, gw, refetchAgentTags, refetchAllTags]);

  const handleAddTag = useCallback(async (tag: string) => {
    if (isEngram || !agentId || tagsSaving || agentTagsList.includes(tag)) return;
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
  }, [isEngram, agentId, tagsSaving, agentTagsList, gw, refetchAgentTags, refetchAllTags]);

  const handleDeleteAgent = async () => {
    if (isEngram || !agentId || deleting) return;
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
    if (isEngram) return;
    setNameDraft(name);
    setEditingName(true);
  };

  const handleNameSave = async (newName: string) => {
    if (isEngram) return;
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
      serverAgentAuto.current = isAutoPick(rule?.use);
      setAgentAuto(serverAgentAuto.current);
      setModelListLoading(false);
    }).catch(() => { if (!cancelled) setModelListLoading(false); });
    return () => { cancelled = true; };
  }, [agentId, gwStatus, routingApi]);

  const agentModelDirty =
    !modelListsEqual(agentModelList, serverModelList.current) || agentAuto !== serverAgentAuto.current;

  const handleAgentModelApply = async () => {
    if (!agentId) return;
    setModelSaving(true);
    try {
      // Read-modify-write the routing table: upsert (or drop, when emptied)
      // the agent-scoped rule. Applies on the next message -- no restart.
      const table = await routingApi.getTable();
      await routingApi.setTable(withAgentRule(table, agentId, agentModelList, { auto: agentAuto }));
      serverModelList.current = [...agentModelList];
      serverAgentAuto.current = agentAuto;
      await agentsMonitor.refresh();
      toast.success(agentModelList.length > 0 || agentAuto ? `Model routing updated` : "Model cleared (using default)");
    } catch (err) {
      setAgentModelList(serverModelList.current);
      setAgentAuto(serverAgentAuto.current);
      toast.error(`Failed to update model: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const handleAgentModelDiscard = () => {
    setAgentModelList(serverModelList.current);
    setAgentAuto(serverAgentAuto.current);
  };

  const emoji = agent?.identity?.emoji;
  const avatarUrl = resolveAvatarRef(agent?.identity?.avatarUrl);
  const color = cardColor(agentIndex >= 0 ? agentIndex : 0);

  // `compactHeader` shrinks the agent header + hides strengths/tags; applies
  // to tabs that prefer maximum vertical space for their content (Advanced).
  const compactHeader = displayTopTab === "Advanced";
  const compact = compactHeader; // kept for the header JSX branches below
  // The compact header shrinks the avatar to a thumbnail too small to carry a
  // button; the agent-scoped sidebar's New chat still reaches this agent there.
  const chatOnAvatar = detailAccess.showChat && !compact;
  // The chat button takes the avatar's bottom-right corner, so a sandboxed
  // agent's lock moves to the bottom-left while it is there.
  const lockCorner = chatOnAvatar ? "!bottom-1 !left-1 !right-auto" : "!bottom-1 !right-1";

  const agentHeaderJSX = (
    <>
      <div className={`flex items-start transition-all duration-150 ease-in-out ${compact ? "gap-3 items-center" : "gap-3 sm:gap-5"}`}>
        {/* The page carries its own way back to the list at every width,
            where the top bar used to (private-repo/1p/plans/ui-shell/, B1 as overturned). */}
        <PageBackButton to="/agents" label="Back to Agents" />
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
              editable={detailAccess.editableIdentity}
            />
            {agent?.sandbox ? <AgentAvatarLock size="md" className={lockCorner} /> : null}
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
              editable={detailAccess.editableIdentity}
            />
            {agent?.sandbox ? <AgentAvatarLock size="lg" className={lockCorner} /> : null}
          </div>
          {/* On the picture's corner rather than at the end of the name row:
              the status corner's bell floats over the row's right edge on
              every page. The wrapper takes the size of whichever avatar is
              showing, so one button lands on the right corner at both sizes. */}
          {chatOnAvatar && agent?.id ? <AgentChatButton agentId={agent.id} agentName={name} /> : null}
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
              editable={detailAccess.editableIdentity}
            />
            {/* The one page that is ABOUT this agent said nothing about whose
                it is. The tabs it withholds and the notice below explain the
                consequence; this says the fact, in the same words and the same
                component the roster, the pickers and the chat cards use. */}
            {isRemoteAgent(agent) && <RemoteAgentBadge />}
            {isEngram && (
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-primary/10 text-primary shrink-0">
                <Shield className="h-3 w-3" />
                System
              </span>
            )}
            {agent?.isDefault && (
              <span className="text-[10px] sm:text-[11px] font-medium px-1.5 sm:px-2 py-0.5 rounded-full bg-primary/10 text-primary shrink-0">Default agent</span>
            )}
          </div>
          <div className={`grid transition-all duration-150 ease-in-out ${compact ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"}`}>
            <div className="overflow-hidden">
              {/* Where its name, picture and emoji live: renaming the card renames the agent. */}
              {agent?.contactId ? (
                <p className="mb-1.5 text-xs text-muted-foreground" data-agent-card-link={agent.contactId}>
                  Its name, picture and emoji are kept on{" "}
                  <RouterLink
                    to={agentCardPath(agent.contactId)}
                    className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
                  >
                    its contact card
                  </RouterLink>
                </p>
              ) : null}
              {agent?.profile?.strengths && (
                <p className="text-sm text-muted-foreground leading-relaxed">{agent.profile.strengths}</p>
              )}
              {detailAccess.showTagsEditor && <div className="flex flex-wrap items-center gap-3 mt-2.5">
                <AgentTagsEditor
                  currentTags={agentTagsList}
                  allTags={allTagsList}
                  saving={tagsSaving}
                  onAdd={handleAddTag}
                  onRemove={handleRemoveTag}
                />
              </div>}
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
            displayTopTab === tab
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
    // A file in the agent's workspace opens as a tab beside the page (private-repo/1p/plans/panels/ ruling 35).
    <PageWithTabs
      scope={agentId ? `agent:${agentId}` : null}
      files={agentWorkspace ? { workspaceId: agentWorkspace.workspace.id, title: agentWorkspace.workspace.name } : null}
    >
    <div className="flex min-w-0 flex-col h-full overflow-auto" style={{ scrollbarGutter: "stable" }}>
      {/* Header + tabs -- always mounted, transitions between compact/full */}
      <div className={`shrink-0 px-6 w-full transition-all duration-150 ease-in-out ${compactHeader ? "pt-3 space-y-2" : "pt-6 space-y-6"}`}>
        {agentHeaderJSX}
        {remoteControls.reason ? (
          <Notice
            tone="info"
            accent
            role="status"
            data-remote-agent-notice="true"
          >
            <NoticeText>{remoteControls.reason}</NoticeText>
            {/* Only for an agent the roster SAID runs elsewhere. An undescribed
                one takes the same withheld tabs and the same banner, but there
                is no other installation to ask, so there is no button. */}
            {remoteControls.remote && agent?.id ? (
              <NoticeEnd>
                <ImportedProfileRefresh localAgentId={agent.id} />
              </NoticeEnd>
            ) : null}
          </Notice>
        ) : null}
        {tabBarJSX(false)}
      </div>

      {/* Tab body -- full-width to match the rest of the app */}
          <div className="px-6 pt-6 pb-6 space-y-6 w-full">

      {/* Tab content */}
      {displayTopTab === "Task" && (
        <TasksTab agentId={agentId} api={api} />
      )}

      {displayTopTab === "Workspace" && (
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

      {displayTopTab === "Skills" && (
        <SkillsTab agentId={agentId!} agentProfile={agent?.profile} workspaceId={agentWorkspace?.workspace.id} projectId={scopeProjectId} projectName={selectedProject?.name} projectScopeReady={projectScopeReady} onStartImportChat={handleStartImportChat} initialSubTab={urlSubTab ?? undefined} onSubTabChange={handleSubTabChange} />
      )}

      {displayTopTab === "Info" && (
        <InfoTab
          workspaceId={agentWorkspace?.workspace.id}
          // An agent that runs on another installation reads its own owner's card, never this one.
          showOperatorNotesLink={remoteControls.hiddenTabs.length === 0}
          initialSubTab={urlSubTab ?? undefined}
          onSubTabChange={handleSubTabChange}
        />
      )}

      {displayTopTab === "Projects" && agentId && (
        <EntityProjectsTab entityType="agent" entityId={agentId} entityLabel="this agent" />
      )}

      {displayTopTab === "Advanced" && (
        <div>
          {/* Sub-tab bar -- pill style */}
          {!isEngram && <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background pt-1 -mt-1 pb-0 mb-6">
            {ADVANCED_SUB_TABS.filter((t) => showPromptSubTab || t.key !== "prompt").map((tab) => (
              <button
                key={tab.key}
                onClick={() => setAdvancedSubTab(tab.key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full transition-colors whitespace-nowrap ${
                  displayAdvancedSubTab === tab.key
                    ? tab.key === "dangerous" ? "bg-destructive text-destructive-foreground" : "bg-primary text-primary-foreground"
                    : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {tab.key === "permissions" && permissions.display ? (
                  // The agent's mode, in its colour; on the selected pill it takes
                  // the pill's own text colour so it never clashes with the fill.
                  <PermissionModeIcon
                    mode={permissions.display.mode}
                    className={`h-3.5 w-3.5${displayAdvancedSubTab === tab.key ? " text-current" : ""}`}
                  />
                ) : null}
                {tab.label}
              </button>
            ))}
          </div>}

          {displayAdvancedSubTab === "permissions" && agentId && (
            <AgentPermissionsTab
              agent={agent}
              permissions={permissions}
              agents={agents}
              onOpenTools={() => setAdvancedSubTab("tools")}
            />
          )}

          {displayAdvancedSubTab === "models" && (
            <div className="bg-card shadow-surface rounded-xl p-5 space-y-3">
              <AutoPickToggle on={agentAuto} onChange={setAgentAuto} disabled={modelSaving} />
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

          {displayAdvancedSubTab === "voice" && agentId && (
            <AgentVoiceEditor agentId={agentId} />
          )}

          {displayAdvancedSubTab === "tools" && agentId && (
            <AgentToolsTab agentId={agentId} agentLabel={agent?.name} />
          )}

          {displayAdvancedSubTab === "memory" && agentId && (
            <div className="bg-card border border-border rounded-xl p-5">
              <AgentMemoryAccess agentId={agentId} />
            </div>
          )}

          {displayAdvancedSubTab === "prompt" && showPromptSubTab && agentId && (
            <PromptTab
              agentId={agentId}
              profile={agent?.profile}
              agents={(agentsState?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))}
            />
          )}

          {displayAdvancedSubTab === "dangerous" && (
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
                <Notice tone="danger" accent>
                  <AlertTriangle aria-hidden="true" />
                  <NoticeTitle><h3>Danger zone</h3></NoticeTitle>
                  <NoticeText>
                    Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
                  </NoticeText>
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => setDeleteStep(1)}
                      className="inline-flex items-center gap-2 px-5 py-2 rounded-full border border-destructive text-destructive text-sm font-semibold hover:bg-destructive hover:text-destructive-foreground transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Delete this agent
                    </button>
                  </div>
                </Notice>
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

      {/* Modals -- always mounted */}
      {/* Delete confirmation modal -- step 1 */}
      {!isEngram && deleteStep === 1 && (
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
              The runtime will restart after deletion. The page will reload automatically.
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
      {!isEngram && deleteStep === 2 && (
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
              The runtime will restart after this operation completes.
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
    </PageWithTabs>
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


function SkillsTab({ agentId, agentProfile, workspaceId, projectId, projectName, projectScopeReady, onStartImportChat, initialSubTab, onSubTabChange }: {
  agentId: string;
  agentProfile?: AgentProfile;
  isDefault?: boolean;
  workspaceId?: string;
  projectId?: string;
  projectName?: string;
  projectScopeReady: boolean;
  onStartImportChat?: (pending: PendingSession) => void;
  initialSubTab?: string;
  onSubTabChange?: (tab: string) => void;
}) {
  const navigate = useNavigate();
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
  const [skillsConfigLoaded, setSkillsConfigLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  // Load defaults on mount
  useEffect(() => {
    if (gwStatus === "connected") {
      getSkillDefaults(gw, agentId).then((config) => {
        setSkillsConfig(config);
        setSkillsConfigLoaded(true);
      });
    }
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

  // The selected project changes which project-owned skills are effective. Keep
  // the payload keyed so a previous project's rows never paint under a new scope.
  const { skills: agentSkills, failed: agentSkillsFailed, unresolved: unresolvedSkills } = useScopedAgentSkillList(
    gw,
    agentId,
    projectId,
    projectScopeReady && gwStatus === "connected",
    subTab,
  );
  // A broken `skills.status` is not an empty roster. Fall back to the instance
  // list when the scoped lookup fails, as this tab did before it was scoped --
  // otherwise an error renders as "this agent has no skills".
  const skills = useSkillList();
  const effectiveSkills = useMemo(
    () => agentSkills ?? (agentSkillsFailed ? skills : []),
    [agentSkills, agentSkillsFailed, skills],
  );

  // Declared names that exist nowhere, as the runtime reported them. A
  // force-loaded or hinted name removed here since that report drops out of
  // it without waiting for the next one.
  const visibleUnresolved = useMemo(
    () =>
      !skillsConfigLoaded ? [] : unresolvedSkills
        .map((skill) => ({
          ...skill,
          declaredIn: skill.declaredIn.filter(
            (source) =>
              (source !== "force-loaded" || forceLoadedSet.has(skill.name)) &&
              (source !== "hinted" || hintedSet.has(skill.name)),
          ),
        }))
        .filter((skill) => skill.declaredIn.length > 0),
    [skillsConfigLoaded, unresolvedSkills, forceLoadedSet, hintedSet],
  );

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
    const message = `Please import the skill at this URL using the skill-marketplace skill.\n\nURL: ${url}\n\nUse skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to fetch, scan, and install the skill. If the skill's frontmatter doesn't include an emoji in metadata.player-one.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;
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
    const message = `I've uploaded ${collected.length} file(s) to your workspace for skill import.\n\nFiles: ${fileList}\nWorkspace path: ${tmpDir}/\n\nPlease import this skill using the skill-marketplace skill. Use skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to scan and install the skill from the workspace path above. If the skill's frontmatter doesn't include an emoji in metadata.player-one.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;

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
    const message = `I've uploaded ${collected.length} file(s) to your workspace for skill import.\n\nFiles: ${fileList}\nWorkspace path: ${tmpDir}/\n\nPlease import this skill using the skill-marketplace skill. Use skills_search to find "skill-marketplace", read the SKILL.md, then follow its installation procedure to scan and install the skill from the workspace path above. If the skill's frontmatter doesn't include an emoji in metadata.player-one.emoji, add an appropriate one. After installing, call skills_refresh to rebuild the skills index.`;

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

          <UnresolvedSkillsNotice unresolved={visibleUnresolved} onRemove={removeSkill} disabled={saving} />

          {/* Unified skills list (flat, paginated) */}
          {agentSkills === null ? (
            <div className="py-8 text-center text-sm text-muted-foreground" role="status">
              Loading skills…
            </div>
          ) : filtered.length === 0 ? (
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
                  const projectOwned = Boolean(s.projectId);
                  if (projectOwned) {
                    rowActions.push({
                      key: "manage-project-skill",
                      label: "Manage project skill",
                      onSelect: () => navigate(PROJECT_MANAGE_SKILLS_ROUTE),
                    });
                  } else if (s.tier === "force-loaded") {
                    rowActions.push({ key: "hint", label: "Demote to hinted", disabled: saving, onSelect: () => addHinted(s.name) });
                  } else {
                    rowActions.push({
                      key: "force",
                      label: s.tier === "hinted" ? "Promote to force-loaded" : "Force-load",
                      disabled: saving,
                      onSelect: () => addForceLoaded(s.name),
                    });
                  }
                  if (projectOwned) {
                    // Project-owned visibility is managed by the project, not
                    // written into this agent's local skill configuration.
                  } else if (s.tier === "discoverable") {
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
                        {projectOwned && (
                          <button
                            type="button"
                            className="max-w-48 truncate rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-accent"
                            title={`Managed by project ${projectName || s.projectId}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              navigate(PROJECT_MANAGE_SKILLS_ROUTE);
                            }}
                          >
                            Project: {projectName || s.projectId}
                          </button>
                        )}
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
                      {!projectOwned && s.tier === "force-loaded" && (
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
                      {!projectOwned && s.tier === "hinted" && (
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
                      {!projectOwned && s.tier === "discoverable" && (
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
            scope={
              preview?.projectId
                ? {
                    kind: "project",
                    projectId: preview.projectId,
                    library: preview.library,
                  }
                : { kind: "workspace", agentId }
            }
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
// Info tab (file tabs + editor) -- uses workspace.files.* directly
// ---------------------------------------------------------------------------

export function InfoTab({ workspaceId, showOperatorNotesLink = true, initialSubTab, onSubTabChange }: { workspaceId: string | undefined; showOperatorNotesLink?: boolean; initialSubTab?: string; onSubTabChange?: (tab: string) => void }) {
  const api = useJobsApi();
  const operator = useOperatorIdentity();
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
  // The runtime's word on a file every prompt cuts (#859), per tab.
  const [fileWarnings, setFileWarnings] = useState<Record<string, string | undefined>>({});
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
          return [tab.key, text, result.warning] as const;
        } catch {
          return [tab.key, null, undefined] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setFileContents(Object.fromEntries(entries.map(([key, text]) => [key, text])));
      setFileWarnings(Object.fromEntries(entries.map(([key, , warning]) => [key, warning])));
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
      // A file over the always-on limit is refused with what to cut; the
      // throw below keeps the editor open with the operator's text in it.
      await api.uploadNamedWorkspaceFile(workspaceId, activeTab, contentBase64, true);
      setFileContents((prev) => ({ ...prev, [activeTab]: draft }));
      // Saved within the limit, so nothing the prompt carries is cut any more.
      setFileWarnings((prev) => ({ ...prev, [activeTab]: undefined }));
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
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1.5 bg-background pt-1 -mt-1 pb-0 mb-6">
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
        {/* Where the User tab was: the operator's notes live on their card. */}
        {showOperatorNotesLink ? (
          <p className="px-1.5 text-xs text-muted-foreground" data-operator-notes-link="true">
            Notes about you are on{" "}
            <RouterLink to={operator.cardPath} className="font-medium text-foreground underline underline-offset-4 hover:text-primary">
              your contact card
            </RouterLink>
          </p>
        ) : null}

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

      {fileWarnings[activeTab] ? (
        <Notice
          tone="warning"
          accent
          role="alert"
          data-instruction-cut-warning="true"
          className="mb-4"
        >
          <AlertTriangle aria-hidden="true" />
          <NoticeText>{fileWarnings[activeTab]}</NoticeText>
          <NoticeText className="text-muted-foreground">Shorten it so the agent reads all of it.</NoticeText>
        </Notice>
      ) : null}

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
  editable = true,
}: {
  agentId: string;
  avatarUrl?: string;
  emoji?: string;
  fallback: string;
  color: string;
  gw: GatewayClient;
  size?: "md" | "lg";
  editable?: boolean;
}) {
  const sizeClasses = size === "lg"
    ? { box: "w-[136px] h-[136px] rounded-lg", text: "text-8xl leading-none", icon: "w-7 h-7" }
    : { box: "w-16 h-16 rounded-lg", text: "text-4xl leading-none", icon: "w-5 h-5" };
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [cropFile, setCropFile] = useState<File | null>(null);

  const handleFileSelect = useCallback((file: File) => {
    if (!editable || !file.type.startsWith("image/") || !gw) return;
    setCropFile(file);
  }, [editable, gw]);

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
      {editable ? <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFileSelect(f);
          e.target.value = "";
        }}
      /> : null}
      <div
        className={`relative group shrink-0 ${editable ? "cursor-pointer" : ""}`}
        onClick={editable ? () => inputRef.current?.click() : undefined}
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
        {editable ? <div className="absolute inset-0 rounded-lg bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
          {uploading ? (
            <Loader2 className={`${sizeClasses.icon} text-white animate-spin`} />
          ) : (
            <Camera className={`${sizeClasses.icon} text-white`} />
          )}
        </div> : null}
      </div>
      {editable ? <AvatarCropDialog
        file={cropFile}
        onConfirm={handleCropConfirm}
        onCancel={() => setCropFile(null)}
      /> : null}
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
  editable = true,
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
  editable?: boolean;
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

  if (editable && editing) {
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
      {editable ? <button
        type="button"
        onClick={onEdit}
        className="text-muted-foreground/0 group-hover:text-muted-foreground/40 hover:!text-foreground transition-colors"
        title="Rename agent"
      >
        <Pencil className="w-3.5 h-3.5" />
      </button> : null}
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
    if (!trimmed || isSystemAgentTag(trimmed)) return;
    onAdd(trimmed);
    setNewTag("");
    setShowCreate(false);
  };
  const selectableTags = allTags.filter((item) => !isSystemAgentTag(item.tag));

  return (
    <div className="flex flex-wrap items-center gap-1.5" ref={ref}>
      {/* Current tag pills */}
      {currentTags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
        >
          {tag}
          {isSystemAgentTag(tag) ? (
            <Shield className="h-3 w-3" aria-label="System tag is locked" />
          ) : (
            <button
              type="button"
              onClick={() => onRemove(tag)}
              disabled={saving}
              className="hover:text-destructive transition-colors disabled:opacity-50"
              aria-label={`Remove ${tag} tag`}
            >
              <X className="w-3 h-3" />
            </button>
          )}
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
              {selectableTags.length === 0 && (
                <p className="px-3 py-2 text-xs text-muted-foreground">No tags yet</p>
              )}
              {selectableTags.map((t) => {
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
                    disabled={saving || !newTag.trim() || isSystemAgentTag(newTag)}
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
