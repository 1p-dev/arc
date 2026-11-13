import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import {
  Archive,
  ArchiveRestore,
  Check,
  Folder,
  FolderInput,
  GitFork,
  Info,
  Loader2,
  MoreVertical,
  FolderOpen,
  Pencil,
  Pin,
} from "lucide-react";
import { toast } from "sonner";
import { cleanTitle, formatAge } from "@/components/session-helpers";
import { useLiveTelephoneCall } from "@/lib/telephony-call-store";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ShareDialog } from "@/components/sharing/ShareDialog";
import { SharePillButton } from "@/components/sharing/SharePillButton";
import { ChatSettingsButton } from "@/components/chat-settings/ChatSettingsButton";
import { ChatSettingsLink } from "@/components/chat-settings/ChatSettingsLink";
import { ChatSettingsMenuItem } from "@/components/chat-settings/ChatSettingsMenuItem";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { SEGMENT_ICON_STROKE, ShellTouchReach } from "@/components/shell/corner-segments";
import { FolderPickerPanel } from "@/components/sidebar/recent-chats/FolderPicker";
import { RowActionSheet, useSubmenusAsSheets } from "@/components/RowActionsMenu";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  parseAgentIdFromKey,
  useSession,
} from "@/contexts/SessionContext";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { isA2aHostedSessionKey } from "@/lib/a2a-connections";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { useProject } from "@/contexts/ProjectContext";
import { useOperatorIdentity, useOperatorTeamChatDisplay } from "@/contexts/OperatorIdentityContext";
import { useTeamChatRuns } from "@/components/chat/TeamChatRuns";
import { readTeamChatDisplayMode } from "@/lib/team-chat-display";
import { useGateway } from "@/gateway/hooks";
import { chatProjectMoveMessage, movedChatKeys } from "@/lib/chat-project-move";
import {
  patchCachedSessionIndexEntry,
  useSessionIndexEntry,
} from "@/gateway/sessionIndexReadCache";
import { useAllProjectChatFolders, useChatFolders } from "@/hooks/useChatFolders";
import {
  renameSession,
  useAgentList,
  useSessionGroup,
} from "@/monitors/hooks";
import { NowContext } from "./contexts";

interface ChatHeaderControlsProps {
  sessionKey: string;
  readOnly?: boolean;
  /** Opens the workspace file browser in the right panel. The chat workspace
   *  supplies this whenever the surface has a right panel and a workspace to
   *  browse; without it there is no Files item. It is the first item of the
   *  actions menu (a read-only chat, which has no menu, gets a row in the
   *  information panel). It exists because the panel used to be openable only
   *  by the agent's `workspace_show` tool -- a person had the thin edge tab on
   *  desktop and nothing at all on mobile. */
  onOpenPreview?: () => void;
  /** No box of its own: the controls sit in a bar that already has one (the
   *  Sidekick panel's chat bar, SidekickChatBar) rather than floating over the
   *  transcript. */
  flat?: boolean;
}

/**
 * The floating triggers' touch reach: 9px above and below the 26px circle
 * (44px tall), and only half the 4px gap to each side, so neighbours never
 * take each other's presses.
 */
const FLOATING_REACH = "-bottom-[9px] -left-0.5 -right-0.5 -top-[9px]";

const chatDateFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** Floating chat information and action controls. The parent Thread positions
 * this at the top-left without reserving any space in the transcript. */
export function ChatHeaderControls({ sessionKey, readOnly = false, onOpenPreview, flat = false }: ChatHeaderControlsProps) {
  const navigate = useNavigate();
  const gw = useGateway();
  const now = useContext(NowContext);
  const {
    activeSession,
    continueSession,
    forkSession,
    setChatTitle,
  } = useSession();
  const agents = useAgentList();
  // The folders' local cache is keyed by the operator's name (their contact card).
  const chatFolderOwner = useOperatorIdentity().displayName;
  const {
    enabled: projectsEnabled,
    projects,
    allProjects,
    lastProjectId,
    ready: projectScopeReady,
  } = useProject();
  const projectOrganisation = projectScopeReady;
  const allProjectOrganisation = projectScopeReady && projectsEnabled && allProjects;
  const concreteFolders = useChatFolders(
    chatFolderOwner,
    lastProjectId,
    projectScopeReady && !allProjectOrganisation,
  );
  const allProjectFolders = useAllProjectChatFolders(
    chatFolderOwner,
    projects.map((project) => project.id),
    allProjectOrganisation,
  );
  const folders = allProjectOrganisation ? allProjectFolders : concreteFolders;
  const { showInline, toggle: toggleSubagentChats } = useSubagentInline();
  // How messages between agents show: the operator's one setting for every
  // chat, offered where it applies and the chat has some.
  const { offered: teamMessagesOffered } = useTeamChatRuns();
  const teamDisplay = useOperatorTeamChatDisplay();
  const chooseTeamDisplay = async (value: string) => {
    const ok = await teamDisplay.setMode(readTeamChatDisplayMode(value));
    if (!ok) toast.error("Couldn't change how team messages show. Try again.");
  };
  const group = useSessionGroup(sessionKey);
  const meta = useSessionIndexEntry(sessionKey);
  const liveCall = useLiveTelephoneCall(sessionKey);
  // The "Chat settings" modal is the gear's own; the menu item and the panel's
  // link below open it through the chat's address. This only says whether any
  // tab applies, so the panel draws no empty footer.
  const chatSettingsAvailable = useChatSettingsRoute({ sessionKey, readOnly }).available;

  const [infoOpen, setInfoOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const infoTriggerRef = useRef<HTMLButtonElement>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  const panelHandoffRef = useRef<"info" | "actions" | null>(null);
  const renameReturnFocusRef = useRef<HTMLElement | null>(null);
  // The title the dialog opened with. Saving it back is not a rename (#754):
  // it stamped a generated title as the operator's own.
  const renameInitialRef = useRef("");

  useEffect(() => {
    if (!meta || activeSession?.key !== sessionKey) return;
    const rawTitle = meta.title || meta.pinLabel;
    setChatTitle(rawTitle ? cleanTitle(rawTitle) : null);
  }, [activeSession?.key, meta, sessionKey, setChatTitle]);

  useEffect(() => {
    if (!renameOpen) return;
    const frame = requestAnimationFrame(() => renameInputRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [renameOpen]);

  const title = cleanTitle(meta?.title || meta?.pinLabel || "") || "Untitled chat";
  const agentId = meta?.agentId || parseAgentIdFromKey(sessionKey) || "main";
  const agent = agents.find((entry) => entry.id === agentId);
  const agentLabel = agent?.name || agentId;
  // A chat another installation started with one of our shared agents: the
  // key's shape, on an agent that runs HERE (an imported agent's direct chat
  // never is one). Only such a chat can have another connection invited in:
  // the Share dialog offers the chat kind's link there (private-repo/1p/plans/shared-documents/ Q19).
  const hostedChat = isA2aHostedSessionKey(sessionKey) && !isRemoteAgent(agent);
  const createdDate = useMemo(() => {
    if (!meta?.createdAt) return null;
    const timestamp = new Date(meta.createdAt);
    return Number.isFinite(timestamp.getTime()) ? chatDateFormatter.format(timestamp) : null;
  }, [meta?.createdAt]);
  const lastMessageAt = meta?.lastTextAt || meta?.createdAt;
  const lastMessageAge = useMemo(() => {
    if (!lastMessageAt) return null;
    const timestamp = new Date(lastMessageAt).getTime();
    return Number.isFinite(timestamp)
      ? formatAge(Math.max(0, now.getTime() - timestamp))
      : null;
  }, [lastMessageAt, now]);
  const pinned = meta?.isPinned === true;
  const archived = meta?.isArchived === true;
  const sessionProjectId = meta?.projectId ?? (!projectsEnabled ? lastProjectId : undefined);
  const currentFolderId = sessionProjectId
    ? folders.folderOf(sessionKey, sessionProjectId)
    : null;
  const ownerFolders = allProjectOrganisation && sessionProjectId
    ? allProjectFolders.foldersForProject(sessionProjectId)
    : folders.folders;
  // The chat's own project is left out of the move picker, which keeps its
  // parents and sub-projects in place in the tree (excludeIds).
  const moveExcludeIds = useMemo(
    () => (sessionProjectId ? [sessionProjectId] : []),
    [sessionProjectId],
  );
  const hasDestinationProject = projects.some((project) => project.id !== sessionProjectId);
  const activeKey = group?.activeKey;
  const participatingAgentCount = useMemo(() => {
    const ids = new Set<string>([agentId]);
    for (const member of group?.members ?? []) {
      if (member.agentId) ids.add(member.agentId);
    }
    return ids.size;
  }, [agentId, group?.members]);
  const hasSubagentChats = (group?.members ?? []).some(
    (member) => member.parentKey === activeKey,
  );

  const startRename = useCallback((returnFocusTo: HTMLElement | null) => {
    renameReturnFocusRef.current = returnFocusTo;
    renameInitialRef.current = title.trim();
    setRenameValue(title);
    setActionsOpen(false);
    setInfoOpen(false);
    setRenameOpen(true);
  }, [title]);

  const confirmRename = useCallback(async () => {
    const nextTitle = renameValue.trim();
    if (!nextTitle || renameBusy) return;
    if (nextTitle === renameInitialRef.current) {
      setRenameOpen(false);
      return;
    }
    setRenameBusy(true);
    try {
      const ok = await renameSession(gw, sessionKey, nextTitle);
      if (!ok) {
        toast.error("Could not rename chat");
        return;
      }
      if (activeSession?.key === sessionKey) setChatTitle(nextTitle);
      patchCachedSessionIndexEntry(gw, sessionKey, { title: nextTitle });
      setRenameOpen(false);
    } catch (error) {
      toast.error(`Could not rename chat: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setRenameBusy(false);
    }
  }, [activeSession?.key, gw, renameBusy, renameValue, sessionKey, setChatTitle]);

  const handlePin = useCallback(async () => {
    if (pinBusy) return;
    setPinBusy(true);
    try {
      const response = await gw.request(
        pinned ? "session_index.unpin" : "session_index.pin",
        pinned ? { sessionKey } : { sessionKey, label: title },
      );
      if (!response.ok) {
        throw new Error(response.error?.message || `Could not ${pinned ? "unpin" : "pin"} chat`);
      }
      if (!pinned) {
        folders.setPinnedOrder([sessionKey, ...folders.pinnedOrder]);
      }
      patchCachedSessionIndexEntry(gw, sessionKey, { isPinned: !pinned });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setPinBusy(false);
    }
  }, [folders, gw, pinBusy, pinned, sessionKey, title]);

  const handleProjectMove = useCallback(async (projectId: string) => {
    if (projectBusy) return;
    setProjectBusy(true);
    try {
      const response = await gw.request("session_index.setProjects", {
        sessionKeys: [sessionKey],
        projectId,
      });
      if (!response.ok) {
        throw new Error(response.error?.message || "The chat could not be moved.");
      }
      if (allProjectOrganisation && sessionProjectId) {
        allProjectFolders.assignScopedChats(
          [{ sessionKey, projectId: sessionProjectId }],
          null,
        );
      } else {
        folders.assignChat(sessionKey, null);
      }
      setActionsOpen(false);
      toast.success(chatProjectMoveMessage([sessionKey], movedChatKeys(response.payload)));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectBusy(false);
    }
  }, [
    allProjectFolders,
    allProjectOrganisation,
    folders,
    gw,
    projectBusy,
    sessionKey,
    sessionProjectId,
  ]);

  const handleArchive = useCallback(async () => {
    if (archiveBusy) return;
    setArchiveBusy(true);
    try {
      const response = await gw.request(
        archived ? "session_index.unarchive" : "session_index.archive",
        { sessionKey },
      );
      if (!response.ok) {
        throw new Error(response.error?.message || `Could not ${archived ? "unhide" : "hide"} chat`);
      }
      patchCachedSessionIndexEntry(gw, sessionKey, { isArchived: !archived });
      toast.success(archived ? "Chat restored to the sidebar" : "Chat hidden from the sidebar");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setArchiveBusy(false);
    }
  }, [archiveBusy, archived, gw, sessionKey]);

  const handleFork = useCallback(async () => {
    if (forkBusy) return;
    setForkBusy(true);
    try {
      const result = await forkSession(sessionKey);
      await continueSession(result.sessionKey);
      navigate(`/chat/${result.sessionKey.replaceAll(":", "/")}`, { replace: true });
      toast.success(`Forked chat (${result.messagesCopied} messages)`);
    } catch (error) {
      toast.error(`Fork failed: ${error instanceof Error ? error.message : String(error)}`);
      setForkBusy(false);
    }
  }, [continueSession, forkBusy, forkSession, navigate, sessionKey]);

  // Floating, the controls are the mock's .chat-controls: 26px circles in the
  // muted tone, the hover tone under the pointer and while their panel is open,
  // with the corner's 16px glyphs at its 1.75 stroke (B34). A touch screen gets
  // a finger's reach of about 44px tall (FLOATING_REACH). Flat, in the Player One
  // Sidekick panel's chat bar, they keep that bar's sizes.
  const triggerClass = flat
    ? "h-9 w-9 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground md:h-8 md:w-8"
    : "relative h-[26px] w-[26px] rounded-full text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";
  const iconStroke = flat ? undefined : SEGMENT_ICON_STROKE;
  const reach = flat ? null : <ShellTouchReach className={FLOATING_REACH} />;

  // The chat's files, as a Files tab beside the chat (private-repo/1p/plans/panels/).
  // Operator 2026-11-13: not an icon in the bar; the first item of the actions menu,
  // and in a read-only chat (which has no menu) a row at the foot of the information panel.
  const openFiles = () => {
    setInfoOpen(false);
    setActionsOpen(false);
    onOpenPreview?.();
  };

  // The two pickers, as the desktop's side-opening submenus or, on a phone
  // and in the Sidekick panel, as bottom sheets (RowActionSheet: a Radix
  // submenu assumes room beside the menu, and a 460 px column has none).
  const sheets = useSubmenusAsSheets();
  const [sheet, setSheet] = useState<"folder" | "project" | null>(null);
  const canMoveToFolder = projectOrganisation && (!allProjectOrganisation || !!sessionProjectId);
  const canMoveToProject = projectsEnabled && !projectBusy && hasDestinationProject;
  const folderPicker = (close: () => void) => (
    <FolderPickerPanel
      folders={ownerFolders}
      value={currentFolderId}
      onChange={(folderId) => {
        if (allProjectOrganisation && sessionProjectId) {
          allProjectFolders.assignScopedChats(
            [{ sessionKey, projectId: sessionProjectId }],
            folderId,
          );
        } else {
          folders.assignChat(sessionKey, folderId);
        }
      }}
      onCreate={(name) => allProjectOrganisation && sessionProjectId
        ? allProjectFolders.createFolderInProject(
            sessionProjectId,
            name,
            sessionKey,
          )
        : folders.createFolder(name, sessionKey)}
      onRequestClose={close}
    />
  );
  const projectPicker = (close: () => void) => (
    <ProjectPickerPanel
      projects={projects}
      excludeIds={moveExcludeIds}
      onChange={(projectId) => { void handleProjectMove(projectId); }}
      onRequestClose={close}
    />
  );

  return (
    <div
      data-testid="chat-header-controls"
      // Floating, the pill is the floating row's one surface (.shell-float in
      // index.css, B34): h-8, rounded-full, opaque bg-card on the raised tier
      // with the inset square backing; 4px in at the sides, 4px between the
      // buttons, as the mock's .chat-controls.
      className={flat
        ? "pointer-events-auto flex items-center"
        : "shell-float pointer-events-auto flex items-center gap-1 px-1"}
    >
      {liveCall ? <LiveCallBadge text="Live call" className="pl-2 pr-1.5" /> : null}
      {!readOnly && (
        <SharePillButton
          sessionKey={sessionKey}
          triggerClass={triggerClass}
          iconStroke={iconStroke}
          reach={reach}
          onOpen={() => {
            setInfoOpen(false);
            setActionsOpen(false);
            setShareOpen(true);
          }}
        />
      )}

      <Popover
        open={infoOpen}
        onOpenChange={(open) => {
          setInfoOpen(open);
          if (open) setActionsOpen(false);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            ref={infoTriggerRef}
            type="button"
            variant="ghost"
            size="icon"
            className={triggerClass}
            aria-label="Chat information"
            onPointerDownCapture={() => {
              if (actionsOpen) panelHandoffRef.current = "info";
            }}
          >
            <Info className="h-4 w-4" strokeWidth={iconStroke} />
            {reach}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          arrow
          align="start"
          aria-label="Chat information"
          className="w-[min(19rem,calc(100vw-1.5rem))] p-0"
          onCloseAutoFocus={(event) => {
            if (panelHandoffRef.current !== "actions") return;
            event.preventDefault();
            panelHandoffRef.current = null;
          }}
        >
          <div className="flex items-start gap-1 border-b border-border py-3 pl-4 pr-2">
            <h2 className="min-w-0 flex-1 break-words pt-1 text-sm font-semibold leading-snug text-foreground">
              {title}
            </h2>
            {!readOnly && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
                onClick={() => startRename(infoTriggerRef.current)}
                aria-label="Rename chat"
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 px-4 py-3 text-xs">
            <dt className="text-muted-foreground">Agent</dt>
            {/* The chat's own facts panel, where a person checks who they have
                been talking to. `truncate` moved onto the label so the badge
                keeps its size when a long name shortens. */}
            <dd className="flex min-w-0 items-center justify-end gap-1.5 text-right text-foreground">
              <span className="min-w-0 truncate" title={agentLabel}>{agentLabel}</span>
              {isRemoteAgent(agent) && <RemoteAgentBadge className="shrink-0" />}
            </dd>
            {createdDate && (
              <>
                <dt className="text-muted-foreground">Created</dt>
                <dd className="text-right text-foreground">
                  <time dateTime={meta?.createdAt}>{createdDate}</time>
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Participating agents</dt>
            <dd className="text-right tabular-nums text-foreground">{participatingAgentCount}</dd>
            {lastMessageAge && (
              <>
                <dt className="text-muted-foreground">Last message</dt>
                <dd className="text-right text-foreground">{lastMessageAge}</dd>
              </>
            )}
            {typeof meta?.messageCount === "number" && (
              <>
                <dt className="text-muted-foreground">Messages</dt>
                <dd className="text-right tabular-nums text-foreground">{meta.messageCount}</dd>
              </>
            )}
            {meta?.model && (
              <>
                <dt className="text-muted-foreground">Model</dt>
                <dd className="min-w-0 truncate text-right text-foreground" title={meta.model}>{meta.model}</dd>
              </>
            )}
          </dl>
          {(chatSettingsAvailable || (readOnly && onOpenPreview)) && (
            <div className="border-t border-border p-1">
              <ChatSettingsLink
                sessionKey={sessionKey}
                readOnly={readOnly}
                returnFocusTo={infoTriggerRef}
                onNavigate={() => setInfoOpen(false)}
              />
              {readOnly && onOpenPreview && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-8 w-full justify-start px-3 text-sm font-normal"
                  onClick={openFiles}
                >
                  <FolderOpen className="mr-2 h-4 w-4" />
                  Files
                </Button>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>

      <ChatSettingsButton
        sessionKey={sessionKey}
        readOnly={readOnly}
        className={triggerClass}
        iconStroke={iconStroke}
        reach={reach}
      />

      {!readOnly && (
        <DropdownMenu
          modal={false}
          open={actionsOpen}
          onOpenChange={(open) => {
            setActionsOpen(open);
            if (open) setInfoOpen(false);
          }}
        >
        <DropdownMenuTrigger asChild>
          <Button
            ref={actionsTriggerRef}
            type="button"
            variant="ghost"
            size="icon"
            className={triggerClass}
            aria-label="Chat actions"
            onPointerDownCapture={() => {
              if (infoOpen) panelHandoffRef.current = "actions";
            }}
          >
            <MoreVertical className="h-4 w-4" strokeWidth={iconStroke} />
            {reach}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          arrow
          arrowPadding={4}
          align="start"
          className="w-[min(16rem,calc(100vw-1rem))]"
          onCloseAutoFocus={(event) => {
            if (panelHandoffRef.current !== "info") return;
            event.preventDefault();
            panelHandoffRef.current = null;
          }}
        >
          {onOpenPreview && (
            <>
              <DropdownMenuItem onSelect={openFiles}>
                <FolderOpen className="mr-2 h-4 w-4" />
                Files
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem onSelect={() => startRename(actionsTriggerRef.current)}>
            <Pencil className="mr-2 h-4 w-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem disabled={forkBusy} onSelect={() => void handleFork()}>
            {forkBusy
              ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              : <GitFork className="mr-2 h-4 w-4" />
            }
            Fork
          </DropdownMenuItem>
          {projectOrganisation && (
            <DropdownMenuItem disabled={pinBusy} onSelect={() => void handlePin()}>
              {pinBusy
                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                : <Pin className={`mr-2 h-4 w-4 ${pinned ? "fill-current" : ""}`} />
              }
              {pinned ? "Unpin" : "Pin"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={archiveBusy} onSelect={() => void handleArchive()}>
            {archiveBusy
              ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              : archived
                ? <ArchiveRestore className="mr-2 h-4 w-4" />
                : <Archive className="mr-2 h-4 w-4" />
            }
            {archived ? "Unhide" : "Hide from sidebar"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {canMoveToFolder && sheets && (
            <DropdownMenuItem onClick={() => setSheet("folder")}>
              <Folder className="mr-2 h-4 w-4" />
              Move to folder…
            </DropdownMenuItem>
          )}
          {canMoveToFolder && !sheets && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Folder className="mr-2 h-4 w-4" />
                Move to folder…
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                arrow
                className="z-[70] w-72 max-w-[calc(100vw-1rem)] p-0"
              >
                {folderPicker(() => setActionsOpen(false))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {sheets ? (
            <DropdownMenuItem disabled={!canMoveToProject} onClick={() => setSheet("project")}>
              {projectBusy
                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                : <FolderInput className="mr-2 h-4 w-4" />
              }
              Move to project…
            </DropdownMenuItem>
          ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={!canMoveToProject}>
              {projectBusy
                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                : <FolderInput className="mr-2 h-4 w-4" />
              }
              Move to project…
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              arrow
              className="z-[70] w-72 max-w-[calc(100vw-1rem)] p-0"
            >
              {projectPicker(() => setActionsOpen(false))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          )}
          {chatSettingsAvailable && (
            <>
              <DropdownMenuSeparator />
              <ChatSettingsMenuItem
                sessionKey={sessionKey}
                readOnly={readOnly}
                returnFocusTo={actionsTriggerRef}
              />
            </>
          )}
          {hasSubagentChats && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                checked={showInline}
                onCheckedChange={toggleSubagentChats}
                className="cursor-pointer whitespace-nowrap pl-2 [&>span:first-child]:hidden"
              >
                <span
                  data-testid="subagent-chats-checkbox"
                  aria-hidden="true"
                  className={`mr-2 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                    showInline
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-muted/50 text-muted-foreground/40"
                  }`}
                >
                  <Check className="h-3 w-3" />
                </span>
                <span>Subagent chats: {showInline ? "Shown" : "Hidden"}</span>
              </DropdownMenuCheckboxItem>
            </>
          )}
          {teamMessagesOffered && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                Team messages, all chats
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={teamDisplay.mode}
                onValueChange={(value) => void chooseTeamDisplay(value)}
                data-testid="team-messages-display"
              >
                <DropdownMenuRadioItem value="show" className="cursor-pointer">Show</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="compact" className="cursor-pointer">Compact</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="hide" className="cursor-pointer">Hide</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </>
          )}
        </DropdownMenuContent>
        </DropdownMenu>
      )}

      {!readOnly && (
        <Dialog open={renameOpen} onOpenChange={(open) => !renameBusy && setRenameOpen(open)}>
        <DialogContent
          className="w-[min(26rem,calc(100vw-2rem))]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            renameReturnFocusRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
            <DialogDescription>Choose a clear title for this conversation.</DialogDescription>
          </DialogHeader>
          <Input
            ref={renameInputRef}
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void confirmRename();
              }
            }}
            aria-label="Chat title"
            maxLength={64}
          />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={renameBusy} onClick={() => setRenameOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={renameBusy || !renameValue.trim()} onClick={() => void confirmRename()}>
              {renameBusy && <Loader2 className="h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
        </Dialog>
      )}
      {!readOnly && (
        <ShareDialog sessionKey={sessionKey} open={shareOpen} onOpenChange={setShareOpen} hostedChat={hostedChat} />
      )}
      <RowActionSheet
        action={sheet === "folder"
          ? { key: "folder", label: "Move to folder…", submenu: folderPicker }
          : sheet === "project"
            ? { key: "project", label: "Move to project…", submenu: projectPicker }
            : null}
        onClose={() => setSheet(null)}
      />
    </div>
  );
}
