import {
  useCallback,
  useContext,
  useEffect,
  useId,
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
import { ShareMenuItem, ShareWaitingBadge } from "@/components/sharing/ShareMenuItem";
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
  PopoverAnchor,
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
import { CHAT_CONTROLS_POPUP_PLACEMENT, useChatControlsPlacement } from "./chat-controls-placement";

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
   *  Sidekick panel's chat bar, SidekickChatBar) rather than in the strip
   *  beside the input. */
  flat?: boolean;
}

/**
 * The strip's buttons (ChatControlsDock): the shell's 32px round icon button
 * in the muted tone, the hover tone under the pointer and while their panel is
 * open, the corner's 16px glyphs at its 1.75 stroke.
 */
const STRIP_TRIGGER =
  "relative h-8 w-8 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";
/**
 * Their touch reach: 6px out to each side (44px wide), none up or down, since
 * they touch: a neighbour never takes another's press.
 */
const STRIP_REACH = "-left-1.5 -right-1.5 top-0 bottom-0";
/**
 * The folded ⋮: the floating row's surface (.shell-float, B34) as one 32px
 * circle, as the corner's round items are.
 */
const FOLD_TRIGGER =
  "shell-float h-8 w-8 text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";
/**
 * Its touch reach: 6px out to each side (44px wide) and down into the 8px gap
 * above the composer (40px tall), never up, where the last reply's footer and
 * its actions trigger stand when the thread rests at its end: reaching up, the
 * ⋮ took the edge of that trigger's own press (mobile-thread-bands.spec.ts).
 */
const FOLD_REACH = "-left-1.5 -right-1.5 top-0 -bottom-2";

const chatDateFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/**
 * The chat's own controls: information, the Chat settings gear, Share and the
 * actions menu, in that order. Thread stands them beside the input
 * (ChatControlsDock): a vertical strip just outside its right edge where the
 * thread has room, or one ⋮ above its right corner that holds every control
 * where it has not. The Sidekick panel puts them in its chat bar (`flat`). The
 * "Live call" badge is not among them: it keeps the conversation's top left
 * (ChatLiveCallCorner), except in the Sidekick bar, where it leads the row.
 */
export function ChatHeaderControls({ sessionKey, readOnly = false, onOpenPreview, flat = false }: ChatHeaderControlsProps) {
  const placement = useChatControlsPlacement();
  const layout: "bar" | "strip" | "fold" = flat ? "bar" : placement;
  const folded = layout === "fold";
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
  // Whether the information panel is closing because the person pressed or
  // focused something outside it (Radix's own rule for giving focus back).
  const infoLeftOutsideRef = useRef(false);
  // The folded ⋮'s description: the share requests waiting, when there are any.
  const waitingId = useId();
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

  // In the strip the buttons are the shell's 32px round icon buttons, four of
  // one size (STRIP_TRIGGER); folded, the one ⋮ is a floating 32px circle
  // (FOLD_TRIGGER). Flat, in the Player One Sidekick panel's chat bar, they
  // keep that bar's sizes.
  const triggerClass = flat
    ? "h-9 w-9 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground md:h-8 md:w-8"
    : STRIP_TRIGGER;
  const iconStroke = flat ? undefined : SEGMENT_ICON_STROKE;
  const reach = flat ? null : <ShellTouchReach className={STRIP_REACH} />;
  // Where focus goes back to when the information panel, or something opened
  // from it, closes: its own button, or folded, the ⋮ it opened from.
  const infoReturnRef = folded ? actionsTriggerRef : infoTriggerRef;
  // The panel and the menu hang above the strip and the ⋮ and run to their
  // left; in the Sidekick bar they drop below it, as before.
  const popupPlacement = layout === "bar" ? { align: "start" as const } : CHAT_CONTROLS_POPUP_PLACEMENT;
  const menuPlacement = layout === "bar" ? { align: "start" as const, arrowPadding: 4 } : CHAT_CONTROLS_POPUP_PLACEMENT;
  // A read-only chat has no actions menu of its own; folded, the ⋮ is how its
  // information and settings are reached, and it holds only those.
  const showMenu = !readOnly || folded;
  const openShare = () => {
    setInfoOpen(false);
    setActionsOpen(false);
    setShareOpen(true);
  };
  const shareButton = (
    <SharePillButton
      sessionKey={sessionKey}
      triggerClass={triggerClass}
      iconStroke={iconStroke}
      reach={reach}
      onOpen={openShare}
    />
  );
  // The ⋮. Folded it is the one control drawn here, on its own floating
  // surface, and wears the count of share requests waiting, as the strip's
  // Share button does.
  const actionsTrigger = (
    <DropdownMenuTrigger asChild>
      <Button
        ref={actionsTriggerRef}
        type="button"
        variant="ghost"
        size="icon"
        className={folded ? FOLD_TRIGGER : triggerClass}
        aria-label="Chat actions"
        aria-describedby={folded && !readOnly ? waitingId : undefined}
        onPointerDownCapture={() => {
          if (infoOpen) panelHandoffRef.current = "actions";
        }}
      >
        <MoreVertical className="h-4 w-4" strokeWidth={iconStroke} />
        {folded && !readOnly ? <ShareWaitingBadge sessionKey={sessionKey} descriptionId={waitingId} /> : null}
        {folded ? <ShellTouchReach className={FOLD_REACH} /> : reach}
      </Button>
    </DropdownMenuTrigger>
  );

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
      data-chat-controls={layout}
      role={layout === "bar" ? undefined : "group"}
      aria-label={layout === "bar" ? undefined : "Chat controls"}
      // The strip is one column on the floating row's one surface (.shell-float
      // in index.css, B34: rounded-full, opaque bg-card on the raised tier with
      // the inset square backing), its four 32px buttons touching: one button
      // wide, four tall. Folded, the one ⋮ is that surface itself.
      className={layout === "bar"
        ? "pointer-events-auto flex items-center"
        : layout === "strip"
          ? "shell-float pointer-events-auto flex h-auto w-8 flex-col"
          : "pointer-events-auto flex"}
    >
      {layout === "bar" && liveCall ? <LiveCallBadge text="Live call" className="pl-2 pr-1.5" /> : null}
      {/* The Sidekick panel's bar keeps its own order, Share first. */}
      {layout === "bar" && !readOnly ? shareButton : null}
      <Popover
        open={infoOpen}
        onOpenChange={(open) => {
          setInfoOpen(open);
          if (open) setActionsOpen(false);
        }}
      >
        {/* Folded there is no information button: the ⋮'s "Chat information"
            opens the panel on the ⋮ (its PopoverAnchor, below). */}
        {folded ? null : (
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
        )}
        <PopoverContent
          arrow
          {...popupPlacement}
          aria-label="Chat information"
          className="w-[min(19rem,calc(100vw-1.5rem))] p-0"
          onInteractOutside={() => {
            infoLeftOutsideRef.current = true;
          }}
          onCloseAutoFocus={(event) => {
            const leftOutside = infoLeftOutsideRef.current;
            infoLeftOutsideRef.current = false;
            if (panelHandoffRef.current === "actions") {
              event.preventDefault();
              panelHandoffRef.current = null;
              return;
            }
            // Folded, the panel has no button of its own to give focus back
            // to: the ⋮ it opened from takes it, unless the person closed it
            // by going elsewhere (tapping the composer to type keeps focus
            // there, as Radix's own rule does for a trigger).
            if (folded) {
              event.preventDefault();
              if (!leftOutside) actionsTriggerRef.current?.focus();
            }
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
                onClick={() => startRename(infoReturnRef.current)}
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
                returnFocusTo={infoReturnRef}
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

        <ChatSettingsButton
          sessionKey={sessionKey}
          readOnly={readOnly}
          // Folded, the gear is not drawn but stays mounted: it owns the "Chat
          // settings" modal, which the ⋮'s "Chat settings…", the information
          // panel's link and a `?settings=<tab>` address all open.
          className={folded ? "hidden" : triggerClass}
          iconStroke={iconStroke}
          reach={reach}
        />

        {layout === "strip" && !readOnly ? shareButton : null}

        {showMenu && (
          <DropdownMenu
            modal={false}
            open={actionsOpen}
            onOpenChange={(open) => {
              setActionsOpen(open);
              if (open) setInfoOpen(false);
            }}
          >
          {folded ? <PopoverAnchor asChild>{actionsTrigger}</PopoverAnchor> : actionsTrigger}
          <DropdownMenuContent
            arrow
            {...menuPlacement}
            className="w-[min(16rem,calc(100vw-1rem))]"
            onCloseAutoFocus={(event) => {
              if (panelHandoffRef.current !== "info") return;
              event.preventDefault();
              panelHandoffRef.current = null;
            }}
          >
          {folded && (
            // Folded, the strip's three buttons lead the menu, in the strip's
            // order: every control is reachable from the one ⋮.
            <>
              <DropdownMenuItem
                onSelect={() => {
                  panelHandoffRef.current = "info";
                  infoLeftOutsideRef.current = false;
                  setInfoOpen(true);
                }}
              >
                <Info className="mr-2 h-4 w-4" />
                Chat information
              </DropdownMenuItem>
              <ChatSettingsMenuItem
                sessionKey={sessionKey}
                readOnly={readOnly}
                returnFocusTo={actionsTriggerRef}
              />
              {!readOnly && (
                <>
                  <ShareMenuItem sessionKey={sessionKey} onOpen={openShare} />
                  <DropdownMenuSeparator />
                </>
              )}
            </>
          )}
          {!readOnly && (
          <>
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
          {chatSettingsAvailable && !folded && (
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
          </>
          )}
          </DropdownMenuContent>
          </DropdownMenu>
        )}
      </Popover>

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
        <ShareDialog
          sessionKey={sessionKey}
          open={shareOpen}
          onOpenChange={setShareOpen}
          hostedChat={hostedChat}
          // Folded, the dialog opened from a menu item that has gone: focus goes
          // back to the ⋮. From the strip, to the Share button, Radix's default.
          returnFocusTo={folded ? actionsTriggerRef : undefined}
        />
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
