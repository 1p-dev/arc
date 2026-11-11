import { Link as RouterLink, useParams, useNavigate, useSearchParams } from "react-router-dom";
import { Pencil, X, Loader2, ChevronLeft, ChevronRight, FolderOpen, FolderPlus, Upload, Search, Trash2, AlertTriangle, Link } from "lucide-react";
import { useContext, useState, useCallback, useEffect, useMemo, useRef } from "react";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { toast } from "sonner";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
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
import type { AgentEntry, AgentsState } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import { ImportedProfileRefresh } from "@/components/agents/ImportedProfileRefresh";
import type { ChatKickoffState } from "@/lib/chatKickoff";
import { useSession } from "@/contexts/SessionContext";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import { useJobsApi, type NamedWorkspaceDetail } from "@/gateway/jobsApi";
import { useDevMode } from "@/contexts/DevModeContext";
import { PromptTab } from "@/components/PromptTab";
import { usePromptConfig } from "@/monitors/hooks";
import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";
import { AgentMemoryAccess } from "@/components/agent-memory/AgentMemoryAccess";
import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { resolveAvatarRef } from "@/lib/agentAvatar";
import { agentCardPath } from "@/lib/agentCard";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { canManageAgentProjects } from "@/lib/agent-project-policy";
import { PROJECT_MANAGE_SKILLS_ROUTE } from "@/lib/project-routes";
import { agentDetailAccess, agentPermissionSurface, remoteAgentControlPolicy } from "@/lib/agent-detail-policy";
import { AgentPermissionsTab } from "@/components/permissions/AgentPermissionsTab";
import { PermissionModeIcon } from "@/components/permissions/PermissionModeBadge";
import { useAgentPermissions } from "@/components/permissions/useAgentPermissions";
import {
  ADVANCED_SUB_TABS,
  advancedSubTabPath,
  type AdvancedSubTab,
} from "./agents/agent-advanced-tabs";
import {
  SETTINGS_SUB_TABS,
  settingsSubTabPath,
  type SettingsSubTab,
} from "./agents/agent-settings-tabs";
import { AgentStrengthsEditor } from "./agents/AgentStrengthsEditor";
import { useAgentPageTabs } from "./agents/use-agent-page-tabs";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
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
import { AgentIdentity } from "./agents/AgentIdentity";
import { AgentDeleteDialog } from "./agents/AgentDeleteDialog";
import {
  AGENT_PAGE_TABS,
  INFO_FILES,
  INFO_SECTIONS,
  SKILLS_SUB_TABS,
  agentPageLocation,
  agentTabLabel,
  infoSectionFromPath,
  skillsSubTabFromPath,
  type InfoFileKey,
  type SkillsSubTab,
} from "./agents/agent-page-subtabs";

/** The submenu under the menu: the same strip on the page's own tone, a level down. */
const SUBMENU_CLASS = "bg-background";

// -- Top-level tabs ------------------------------------------------------------

// The menu and its order live in agents/agent-page-subtabs.ts.
const BASE_TABS = AGENT_PAGE_TABS;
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
          <Button type="button" variant="secondary" size="sm" className="mt-2 h-8 gap-1.5 text-xs" onClick={() => navigate("/agents")}>
            <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
            Back to agents
          </Button>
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
  // A link from before Settings existed (`/advanced/permissions` and the like)
  // is read in its new place at once, and the address rewritten below.
  const { urlTab, urlSubTab, moved: movedSection } = agentPageLocation(
    pathSegments[0] ?? searchParams.get("tab") ?? null,
    pathSegments[1] ?? searchParams.get("subtab") ?? null,
  );
  useEffect(() => {
    if (!movedSection || isEngram) return;
    navigate(`/agents/${agentId}/${movedSection.tab}/${movedSection.section}`, { replace: true });
  }, [agentId, isEngram, movedSection, navigate]);

  // The URL's tab and section win once the tabs are known: a deep link
  // opened before the roster describes the agent sees only Info at first.
  const {
    topTab,
    setTopTabState,
    settingsSubTab,
    setSettingsSubTabState,
    advancedSubTab,
    setAdvancedSubTabState,
  } = useAgentPageTabs<AgentTab>({
    urlTab,
    urlSubTab,
    tabs: agentTabs,
    fallback: "Info",
    reserved: isEngram ? { tab: "Settings" } : null,
  });
  const displayTopTab: AgentTab = isEngram ? "Settings" : topTab;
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
    if (isEngram && tab !== "Settings") return;
    setTopTabState(tab);
    const base = `/agents/${agentId}`;
    if (tab === "Info") navigate(base, { replace: true });
    else navigate(`${base}/${tab.toLowerCase()}`, { replace: true });
  }, [isEngram, navigate, agentId]);
  useEffect(() => {
    if (!isEngram || !agentId) return;
    if (urlTab?.toLowerCase() === "settings" && !urlSubTab) return;
    navigate(`/agents/${agentId}/settings`, { replace: true });
  }, [agentId, isEngram, navigate, urlSubTab, urlTab]);
  useEffect(() => {
    if (isEngram) return;
    if (topTab !== "Projects" || (projectsEnabled && projectsTabAvailable)) return;
    setTopTabState("Info");
    navigate(`/agents/${agentId}`, { replace: true });
  }, [agentId, isEngram, navigate, projectsEnabled, projectsTabAvailable, topTab]);
  // Permissions is the first Settings section and the default at the bare
  // /settings path; Engram has Models only (agents/agent-settings-tabs.ts).
  const displaySettingsSubTab: SettingsSubTab = isEngram ? "models" : settingsSubTab;
  const setSettingsSubTab = useCallback((tab: SettingsSubTab) => {
    if (isEngram && tab !== "models") return;
    setSettingsSubTabState(tab);
    navigate(settingsSubTabPath(agentId, tab, isEngram), { replace: true });
  }, [isEngram, navigate, agentId]);
  // Tools is the first Advanced section (agents/agent-advanced-tabs.ts).
  const setAdvancedSubTab = useCallback((tab: AdvancedSubTab) => {
    if (isEngram) return;
    setAdvancedSubTabState(tab);
    navigate(advancedSubTabPath(agentId, tab), { replace: true });
  }, [isEngram, navigate, agentId]);
  // What the agent may run: read only while Settings is open, and only for an
  // agent the modes govern. Lifted here so the submenu shows the same mode as
  // the section.
  const permissionSurface = agentPermissionSurface(agent);
  const permissions = useAgentPermissions(
    agentId,
    !isEngram && displayTopTab === "Settings" && permissionSurface === "modes",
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

  // Info's and Skills' sections are read from the URL, like Settings' and Advanced's.
  const infoSection = infoSectionFromPath(displayTopTab === "Info" ? urlSubTab : null);
  const skillsSubTab = skillsSubTabFromPath(displayTopTab === "Skills" ? urlSubTab : null);
  const advancedSubTabs = ADVANCED_SUB_TABS.filter((t) => showPromptSubTab || t.key !== "prompt");

  /*
   * The page frame every detail page shares (FlowDetail is the reference):
   * the menu at the top with the way back before it, the submenu under it
   * when the tab has sections, both in PageShell's sticky header; then the
   * tab's own content. Only Info carries the agent's picture and name block.
   */
  const menu = (
    <ResponsiveTabHeader
      role="navigation"
      aria-label="Agent sections"
      leading={<PageBackButton to="/agents" label="Back to Agents" className="mr-2" />}
    >
      {agentTabs.map((tab) => (
        <ResponsiveTab key={tab} active={displayTopTab === tab} onClick={() => setTopTab(tab)}>
          {agentTabLabel(tab, name)}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  const submenu = displayTopTab === "Settings" && !isEngram ? (
    <ResponsiveTabHeader role="navigation" aria-label="Settings sections" className={SUBMENU_CLASS}>
      {SETTINGS_SUB_TABS.map((tab) => (
        <ResponsiveTab key={tab.key} active={displaySettingsSubTab === tab.key} onClick={() => setSettingsSubTab(tab.key)}>
          {tab.key === "permissions" && permissions.display ? (
            // The agent's mode, in its colour, before the word.
            <PermissionModeIcon mode={permissions.display.mode} className="mr-1.5 h-3.5 w-3.5" />
          ) : null}
          {tab.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  ) : displayTopTab === "Advanced" && !isEngram ? (
    <ResponsiveTabHeader role="navigation" aria-label="Advanced sections" className={SUBMENU_CLASS}>
      {advancedSubTabs.map((tab) => (
        <ResponsiveTab key={tab.key} active={advancedSubTab === tab.key} onClick={() => setAdvancedSubTab(tab.key)}>
          {tab.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  ) : displayTopTab === "Skills" ? (
    <ResponsiveTabHeader role="navigation" aria-label="Skills sections" className={SUBMENU_CLASS}>
      {SKILLS_SUB_TABS.map((tab) => (
        <ResponsiveTab key={tab.key} active={skillsSubTab === tab.key} onClick={() => handleSubTabChange(tab.key)}>
          {tab.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  ) : displayTopTab === "Info" ? (
    <ResponsiveTabHeader role="navigation" aria-label={`About ${name}`} className={SUBMENU_CLASS}>
      {INFO_SECTIONS.map((section) => (
        <ResponsiveTab key={section.key} active={infoSection === section.key} onClick={() => handleSubTabChange(section.segment)}>
          {section.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  ) : null;

  return (
    // A file in the agent's workspace opens as a tab beside the page (private-repo/1p/plans/panels/ ruling 35).
    <PageWithTabs
      scope={agentId ? `agent:${agentId}` : null}
      files={agentWorkspace ? { workspaceId: agentWorkspace.workspace.id, title: agentWorkspace.workspace.name } : null}
    >
    <PageShell
      fullBleedHeader
      stickyHeader={<>{menu}{submenu}</>}
      pageHeader={displayTopTab === "Info" ? (
        <AgentIdentity
          agent={agent}
          name={name}
          avatarUrl={avatarUrl}
          emoji={emoji}
          color={color}
          gw={gw}
          isEngram={isEngram}
          access={detailAccess}
          nameEdit={{
            editing: editingName,
            draft: nameDraft,
            saving: nameSaving,
            onDraftChange: setNameDraft,
            onEdit: handleNameEdit,
            onSave: handleNameSave,
            onCancel: () => setEditingName(false),
          }}
          tags={{
            current: agentTagsList,
            all: allTagsList,
            saving: tagsSaving,
            onAdd: handleAddTag,
            onRemove: handleRemoveTag,
          }}
        />
      ) : undefined}
    >
      <div className="space-y-6">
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

        {displayTopTab === "Workspace" && (
          agentWorkspace ? (
            // A surface card, not a bordered box, and no rounded clip around a
            // file list of any length (router-design).
            <div className="rounded-xl bg-card shadow-surface">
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
          <SkillsTab agentId={agentId!} workspaceId={agentWorkspace?.workspace.id} projectId={scopeProjectId} projectName={selectedProject?.name} projectScopeReady={projectScopeReady} onStartImportChat={handleStartImportChat} subTab={skillsSubTab} />
        )}

        {displayTopTab === "Info" && infoSection === "strengths" && agentId && (
          <AgentStrengthsEditor agentId={agentId} agentProfile={agent?.profile} />
        )}

        {displayTopTab === "Info" && infoSection !== "strengths" && (
          <InfoTab
            workspaceId={agentWorkspace?.workspace.id}
            // An agent that runs on another installation reads its own owner's card, never this one.
            showOperatorNotesLink={remoteControls.hiddenTabs.length === 0}
            activeFile={infoSection}
            agentContactId={agent?.contactId}
          />
        )}

        {displayTopTab === "Projects" && agentId && (
          <EntityProjectsTab entityType="agent" entityId={agentId} entityLabel="this agent" />
        )}

        {displayTopTab === "Settings" && (
          <>
            {displaySettingsSubTab === "permissions" && agentId && (
              <AgentPermissionsTab
                agent={agent}
                permissions={permissions}
                agents={agents}
                onOpenTools={() => setAdvancedSubTab("tools")}
              />
            )}

            {displaySettingsSubTab === "models" && (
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

            {displaySettingsSubTab === "voice" && agentId && (
              <AgentVoiceEditor agentId={agentId} />
            )}

            {displaySettingsSubTab === "memory" && agentId && (
              <div className="bg-card shadow-surface rounded-xl p-5">
                <AgentMemoryAccess agentId={agentId} />
              </div>
            )}
          </>
        )}

        {displayTopTab === "Advanced" && !isEngram && (
          <>
            {advancedSubTab === "tools" && agentId && (
              <AgentToolsTab agentId={agentId} agentLabel={agent?.name} />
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
                  <section className="rounded-xl bg-card p-5 shadow-surface">
                    <h3 className="mb-1 text-sm font-semibold text-foreground">Make main agent</h3>
                    <p className="mb-4 text-sm text-muted-foreground">
                      Route the &ldquo;main&rdquo; chat surface and unprefixed messages to this agent. Useful for orchestrators that delegate to other agents. Only one main agent at a time.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 text-xs"
                      onClick={async () => {
                        try {
                          const res = await gw.request("agent.setDefault", { agentId });
                          if (res.ok) {
                            toast.success(`${name} is now the main agent.`);
                          } else {
                            toast.error(res.error?.message || (res.payload as { message?: string })?.message || "Failed to set the main agent.");
                          }
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : "Failed to set the main agent.");
                        }
                      }}
                    >
                      Make {name} the main agent
                    </Button>
                  </section>
                )}

                {agent && !agent.isDefault ? (
                  <Notice tone="danger" accent>
                    <AlertTriangle aria-hidden="true" />
                    <NoticeTitle><h3>Danger zone</h3></NoticeTitle>
                    <NoticeText>
                      Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
                    </NoticeText>
                    <div className="mt-3">
                      <Button type="button" variant="destructive" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setDeleteStep(1)}>
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete this agent
                      </Button>
                    </div>
                  </Notice>
                ) : (
                  <p className="text-sm text-muted-foreground py-12 text-center">
                    This is the main agent. To make a different agent the main one, open that agent's Advanced → Dangerous tab.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {!isEngram ? (
        <AgentDeleteDialog
          step={deleteStep}
          name={name}
          agentId={agentId}
          moveFiles={deleteMovingFiles}
          deleting={deleting}
          onMoveFilesChange={setDeleteMovingFiles}
          onStepChange={setDeleteStep}
          onConfirm={() => void handleDeleteAgent()}
        />
      ) : null}
    </PageShell>
    </PageWithTabs>
  );
}

// ---------------------------------------------------------------------------
// (ProfileTab removed -- the strengths editor is under Info: agents/AgentStrengthsEditor.tsx)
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

/** The Skills tab's sections; the page draws their submenu and reads the section from the URL. */
function SkillsTab({ agentId, workspaceId, projectId, projectName, projectScopeReady, onStartImportChat, subTab }: {
  agentId: string;
  isDefault?: boolean;
  workspaceId?: string;
  projectId?: string;
  projectName?: string;
  projectScopeReady: boolean;
  onStartImportChat?: (pending: PendingSession) => void;
  subTab: SkillsSubTab;
}) {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { status: gwStatus } = useGatewayStatus();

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
      {/* Skills sub-tab */}
      {subTab === "select" && (
        <div className="space-y-6">
          {/* Search + filter bar, at the toolbar height (h-8 text-xs). */}
          <div className="flex items-center gap-3 flex-wrap">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search skills..."
                aria-label="Search skills"
                className="h-8 w-full rounded-lg border border-input bg-card pl-8 pr-8 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
              />
              {search && (
                <button type="button" aria-label="Clear search" onClick={() => setSearch("")} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {/* A short multi-state choice is a segmented control: one muted
                track, the chosen word on a raised chip (ui-components). */}
            <ToggleGroup
              type="single"
              value={filter}
              onValueChange={(value) => { if (value) setFilter(value as SkillFilter); }}
              aria-label="Show skills"
              className="h-[34px] gap-0 rounded-[10px] bg-muted p-[3px]"
            >
              {(["all", "force-loaded", "hinted", "discoverable"] as SkillFilter[]).map((f) => (
                <ToggleGroupItem
                  key={f}
                  value={f}
                  className="h-7 rounded-[7px] px-3 text-[13px] font-medium text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-surface"
                >
                  {FILTER_LABELS[f]}
                  {f !== "all" && <span className="ml-1 text-muted-foreground">{tierCounts[f]}</span>}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {saving && <Loader2 className="w-4 h-4 text-muted-foreground animate-spin" />}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => { if (window.confirm("Reset skills to role defaults?")) resetToDefaults(); }}
              disabled={saving}
              className="ml-auto h-8 text-xs text-muted-foreground"
            >
              Reset
            </Button>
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
              <div className="bg-card rounded-xl shadow-surface divide-y divide-border">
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
                      className="flex items-center gap-1 h-8 px-2 rounded-lg text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:text-muted-foreground/40"
                    >
                      <ChevronLeft className="w-4 h-4" /> Prev
                    </button>
                    <span className="px-2 tabular-nums">{safePage + 1} / {pageCount}</span>
                    <button
                      onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                      disabled={safePage >= pageCount - 1}
                      className="flex items-center gap-1 h-8 px-2 rounded-lg text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:text-muted-foreground/40"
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
                    className="h-8 w-full rounded-lg border border-input bg-card pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() => {
                    const trimmed = urlInput.trim();
                    if (trimmed && /^https?:\/\//i.test(trimmed)) {
                      handleUrlImport(trimmed);
                      setUrlInput("");
                    }
                  }}
                  disabled={!urlInput.trim() || !/^https?:\/\//i.test(urlInput.trim())}
                >
                  Import
                </Button>
              </div>
            </>
          ) : (
            <div className="text-sm text-muted-foreground py-8 text-center">
              {!workspaceId ? "No workspace found for this agent. Import requires a workspace." : "Import is not available for this agent."}
            </div>
          )}

          <Notice tone="neutral">
            <NoticeTitle><h4>Tips</h4></NoticeTitle>
            <NoticeText>
              <ul className="space-y-1.5">
                <li>Skills from external sources are often not well organised. Consider pasting them into a chat first to have the agent review and restructure before importing.</li>
                <li>The security scanner checks for prompt injection, credential exfiltration, invisible unicode, and excessive permissions.</li>
                <li>Imported skills go into the agent's workspace skills directory and can be managed from the Skills sub-tab.</li>
              </ul>
            </NoticeText>
          </Notice>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Info tab (file tabs + editor) -- uses workspace.files.* directly
// ---------------------------------------------------------------------------

/**
 * Info's instruction files. The page draws their submenu and reads the file
 * from the URL; this shows the one named, with its Edit and the link to the
 * operator's own card.
 */
export function InfoTab({ workspaceId, showOperatorNotesLink = true, activeFile, agentContactId }: {
  workspaceId: string | undefined;
  showOperatorNotesLink?: boolean;
  activeFile: InfoFileKey;
  /** The agent's own contact card, where its name, picture and emoji are kept. */
  agentContactId?: string;
}) {
  const api = useJobsApi();
  const operator = useOperatorIdentity();
  const activeTab = activeFile;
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
      INFO_FILES.map(async (tab) => {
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

  const activeTabDef = INFO_FILES.find((t) => t.key === activeTab);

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

  // Switching file from the submenu closes an open editor and its error.
  useEffect(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [activeTab]);

  return (
    <div>
      {/* The file's toolbar: one line on where the rest lives, and Edit. */}
      <div className="mb-4 flex min-h-8 flex-wrap items-center gap-3">
        <ContactCardsLine agentContactId={agentContactId} operatorCardPath={showOperatorNotesLink ? operator.cardPath : null} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleEdit}
          disabled={loadingFiles || fileMissing}
          className="ml-auto h-8 gap-1.5 text-xs text-muted-foreground"
        >
          <Pencil className="h-3.5 w-3.5" /> Edit
        </Button>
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

      <AlertDialog open={editWarning} onOpenChange={setEditWarning}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="w-5 h-5 text-[hsl(var(--status-warn))]" aria-hidden="true" />
              Edit with care
            </AlertDialogTitle>
            <AlertDialogDescription>
              This file controls how the agent operates. Incorrect changes may break its behaviour. Only edit if you know what you are doing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction className="h-8 text-xs" onClick={startEditing}>Edit anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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

/**
 * One line on where what the files do not hold is kept: the agent's name,
 * picture and emoji on its own contact card (renaming the card renames the
 * agent), and what agents know about the operator on the operator's card,
 * where the User tab used to be. Either half drops out when it does not apply.
 */
function ContactCardsLine({ agentContactId, operatorCardPath }: { agentContactId?: string; operatorCardPath: string | null }) {
  const linkClass = "font-medium text-foreground underline underline-offset-4 hover:text-primary";
  if (!agentContactId && !operatorCardPath) return null;
  const agentCard = agentContactId ? (
    <RouterLink to={agentCardPath(agentContactId)} className={linkClass} data-agent-card-link={agentContactId}>
      its contact card
    </RouterLink>
  ) : null;
  const operatorCard = operatorCardPath ? (
    <RouterLink to={operatorCardPath} className={linkClass}>your contact card</RouterLink>
  ) : null;
  return (
    <p className="text-xs text-muted-foreground" data-operator-notes-link={operatorCard ? "true" : undefined}>
      {agentCard && operatorCard ? (
        <>Its name, picture and emoji are kept on {agentCard}, and notes about you on {operatorCard}.</>
      ) : agentCard ? (
        <>Its name, picture and emoji are kept on {agentCard}.</>
      ) : (
        <>Notes about you are on {operatorCard}.</>
      )}
    </p>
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
    // A surface card with no rounded clip: an instruction file runs to any length (router-design).
    <div className="bg-card shadow-surface rounded-xl">
      <div className="p-6">
        <div className="prose prose-base dark:prose-invert max-w-none min-h-[200px] prose-headings:text-foreground prose-strong:text-foreground prose-table:text-sm">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{file.content ?? ""}</ReactMarkdown>
        </div>
      </div>
    </div>
  );
}
