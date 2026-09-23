import { useCallback, useContext, type MutableRefObject } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { chatProjectMoveMessage, chatsLeavingProject, movedChatKeys } from "@/lib/chat-project-move";
import {
  moveChatToTrash,
  permanentlyDeleteChat,
  resolveChatTrashSelectionRoots,
  type ChatTrashCandidate,
} from "@/lib/chat-trash";
import {
  describeTrashFailures,
  errorMessage,
  showPersistentTrashError,
  type TrashOperationFailure,
} from "@/lib/trash-notifications";
import type { SidebarDeleteProgress, SidebarSelectionBusyAction } from "./SidebarChatSelectionControls";

/**
 * Everything the sidebar's selection mode can DO to the chats it holds: hide
 * them, move them between folders or projects, and trash or purge them.
 *
 * Split out for size rather than reuse -- it is one caller. Grouping the bulk
 * verbs behind one hook is what makes the list component readable again, and
 * it puts the whole "operator selected N chats and pressed a destructive
 * button" story in one place instead of scattered through 2,000 lines.
 *
 * Every destructive verb runs through `verifiedSelectedChats`, which drops
 * running chats from the selection first: acting on a chat mid-turn is how you
 * corrupt a session, so the check is not optional and not per-caller.
 */
export interface ChatBulkActionsOptions {
  /** Chat-folder store: assignment and creation for the current selection. */
  folders: {
    assignChats: (keys: ReadonlySet<string>, folderId: string | null) => void;
    createFolder: (name: string, keys: string[]) => string | null;
  };
  selectedKeys: Set<string>;
  setSelectedKeys: (update: Set<string> | ((previous: Set<string>) => Set<string>)) => void;
  selectedChats: ChatTrashCandidate[];
  clearSelection: () => void;
  setSelectionMode: (on: boolean) => void;
  setSelectionBusyAction: (action: SidebarSelectionBusyAction) => void;
  selectionAnchorRef: MutableRefObject<string | null>;
  setPickingAgent: (picking: boolean) => void;
  setBusyKeys: (update: (previous: Set<string>) => Set<string>) => void;
  /** Live check for chats mid-turn, so selection never touches a running one. */
  refreshActiveSessionKeys: () => Promise<ReadonlySet<string>>;
  refetch: () => void;
  removeRecentLocal: (keys: readonly string[]) => void;
  removeFolderLocal: (keys: readonly string[]) => void;
  setDeleteSelectionOpen: (open: boolean) => void;
  setDeleteProgress: (
    update: SidebarDeleteProgress | null | ((previous: SidebarDeleteProgress | null) => SidebarDeleteProgress | null),
  ) => void;
  /** Set by the progress dialog's Cancel; read between roots mid-run. */
  deleteCancelRequestedRef: MutableRefObject<boolean>;
  /** Lower-cased key of the chat currently open, or null. */
  activeKey: string | null;
  resetChat: (agentId?: string) => void;
  onNavigate?: () => void;
}

export function useChatBulkActions({
  folders,
  selectedKeys,
  setSelectedKeys,
  selectedChats,
  clearSelection,
  setSelectionMode,
  setSelectionBusyAction,
  selectionAnchorRef,
  setPickingAgent,
  setBusyKeys,
  refreshActiveSessionKeys,
  refetch,
  removeRecentLocal,
  removeFolderLocal,
  setDeleteSelectionOpen,
  setDeleteProgress,
  deleteCancelRequestedRef,
  activeKey,
  resetChat,
  onNavigate,
}: ChatBulkActionsOptions) {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);

  const moveSelectionToFolder = useCallback((folderId: string | null) => {
    folders.assignChats(selectedKeys, folderId);
    clearSelection();
  }, [clearSelection, folders, selectedKeys]);
  const createFolderForSelection = useCallback((name: string): string | null => {
    const folderId = folders.createFolder(name, [...selectedKeys]);
    if (folderId) clearSelection();
    return folderId;
  }, [clearSelection, folders, selectedKeys]);

  const beginSelectionMode = useCallback(async (sessionKey: string) => {
    setBusyKeys((previous) => new Set(previous).add(sessionKey));
    try {
      const runningKeys = await refreshActiveSessionKeys();
      if ([...runningKeys].some((key) => key.toLowerCase() === sessionKey.toLowerCase())) {
        toast.info("This chat is running", {
          description: "Wait for it to finish before selecting it.",
        });
        return;
      }
      setPickingAgent(false);
      selectionAnchorRef.current = sessionKey;
      setSelectedKeys(new Set([sessionKey]));
      setSelectionMode(true);
    } catch (error) {
      toast.error(errorMessage(error, "Running chats could not be checked."));
    } finally {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(sessionKey);
        return next;
      });
    }
  }, [refreshActiveSessionKeys, selectionAnchorRef, setBusyKeys, setPickingAgent, setSelectedKeys, setSelectionMode]);

  const verifiedSelectedChats = useCallback(async (): Promise<ChatTrashCandidate[]> => {
    const runningKeys = await refreshActiveSessionKeys();
    const runningLookup = new Set([...runningKeys].map((key) => key.toLowerCase()));
    const eligible = selectedChats.filter(
      (chat) => !runningLookup.has(chat.sessionKey.toLowerCase()),
    );
    if (eligible.length !== selectedChats.length) {
      const eligibleKeys = new Set(eligible.map((chat) => chat.sessionKey));
      setSelectedKeys(eligibleKeys);
      const skipped = selectedChats.length - eligible.length;
      toast.info(skipped === 1 ? "A running chat was left out" : `${skipped} running chats were left out`);
    }
    if (eligible.length === 0) {
      throw new Error("No idle chats are selected.");
    }
    return eligible;
  }, [refreshActiveSessionKeys, selectedChats, setSelectedKeys]);

  const hideSelection = useCallback(async () => {
    setSelectionBusyAction("hide");
    try {
      const chats = await verifiedSelectedChats();
      const response = await gw.request("session_index.archiveMany", {
        sessionKeys: chats.map((chat) => chat.sessionKey),
      });
      if (!response.ok) {
        throw new Error(response.error?.message ?? "The selected chats could not be hidden.");
      }
      toast.success(chats.length === 1 ? "Chat hidden from the sidebar" : `${chats.length} chats hidden from the sidebar`);
      clearSelection();
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The selected chats could not be hidden."));
    } finally {
      setSelectionBusyAction(null);
    }
  }, [clearSelection, gw, refetch, setSelectionBusyAction, verifiedSelectedChats]);

  const requestChatProjectMove = useCallback(async (
    sessionKeys: readonly string[],
    destinationId: string,
  ) => {
    const response = await gw.request("session_index.setProjects", {
      sessionKeys: [...sessionKeys],
      projectId: destinationId,
    });
    if (!response.ok) {
      throw new Error(response.error?.message ?? "The project move could not be completed.");
    }
    return movedChatKeys(response.payload);
  }, [gw]);

  const moveSelection = useCallback(async (destinationId: string) => {
    setSelectionBusyAction("move");
    try {
      const chats = await verifiedSelectedChats();
      const requestedKeys = chats.map((chat) => chat.sessionKey);
      const moved = await requestChatProjectMove(requestedKeys, destinationId);
      toast.success(chatProjectMoveMessage(requestedKeys, moved));
      const movedKeys = chatsLeavingProject(requestedKeys, moved);
      removeRecentLocal(movedKeys);
      removeFolderLocal(movedKeys);
      clearSelection();
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The selected chats could not be moved."));
    } finally {
      setSelectionBusyAction(null);
    }
  }, [
    clearSelection,
    refetch,
    removeFolderLocal,
    removeRecentLocal,
    requestChatProjectMove,
    setSelectionBusyAction,
    verifiedSelectedChats,
  ]);

  const moveChatToProject = useCallback(async (
    sessionKey: string,
    destinationId: string,
  ) => {
    setBusyKeys((previous) => new Set(previous).add(sessionKey));
    try {
      const moved = await requestChatProjectMove([sessionKey], destinationId);
      toast.success(chatProjectMoveMessage([sessionKey], moved));
      const movedKeys = chatsLeavingProject([sessionKey], moved);
      removeRecentLocal(movedKeys);
      removeFolderLocal(movedKeys);
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The chat could not be moved."));
    } finally {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(sessionKey);
        return next;
      });
    }
  }, [
    refetch,
    removeFolderLocal,
    removeRecentLocal,
    requestChatProjectMove,
    setBusyKeys,
  ]);

  const runDeleteSelection = useCallback(async (action: "trash" | "purge") => {
    setDeleteSelectionOpen(false);
    setSelectionBusyAction(action);
    deleteCancelRequestedRef.current = false;
    const successfulSelectedKeys = new Set<string>();
    try {
      const chats = await verifiedSelectedChats();
      const showProgress = chats.length > 2;
      if (showProgress) {
        setDeleteProgress({
          action,
          completed: 0,
          total: chats.length,
          currentTitle: "Checking linked chats",
          cancelRequested: false,
          preparing: true,
        });
      }
      const roots = await resolveChatTrashSelectionRoots(gw, chats);
      if (roots.length === 0) throw new Error("No deletable chat roots were found.");
      if (showProgress) {
        setDeleteProgress({
          action,
          completed: 0,
          total: roots.length,
          currentTitle: chatTitleOrDefault(roots[0]?.title),
          cancelRequested: false,
          preparing: false,
        });
      }

      const failures: TrashOperationFailure[] = [];
      let completed = 0;
      for (let index = 0; index < roots.length; index += 1) {
        if (deleteCancelRequestedRef.current) break;
        const root = roots[index]!;
        if (showProgress) {
          setDeleteProgress((previous) => previous
            ? {
                ...previous,
                currentTitle: chatTitleOrDefault(root.title),
                preparing: false,
              }
            : previous);
        }
        try {
          if (action === "trash") {
            await moveChatToTrash(gw, root.sessionKey);
          } else {
            await permanentlyDeleteChat(gw, root);
          }
          for (const key of root.selectedKeys) successfulSelectedKeys.add(key);
        } catch (error) {
          failures.push({
            title: chatTitleOrDefault(root.title),
            message: errorMessage(
              error,
              action === "trash"
                ? "The chat could not be moved to Trash."
                : "The chat could not be permanently deleted.",
            ),
          });
        } finally {
          completed = index + 1;
          if (showProgress) {
            setDeleteProgress((previous) => previous
              ? { ...previous, completed }
              : previous);
          }
        }
      }

      const cancelled = completed < roots.length;
      setSelectedKeys((previous) => {
        const next = new Set(previous);
        successfulSelectedKeys.forEach((key) => next.delete(key));
        return next;
      });
      refetch();

      if (activeKey && [...successfulSelectedKeys].some((key) => key.toLowerCase() === activeKey)) {
        const activeChat = chats.find((chat) => chat.sessionKey.toLowerCase() === activeKey);
        resetChat(activeChat?.agentId);
        navigate(activeChat?.agentId && activeChat.agentId !== "main" ? `/chat/${activeChat.agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }

      const actionLabel = action === "trash" ? "moved to Trash" : "permanently deleted";
      if (failures.length > 0) {
        showPersistentTrashError(
          `${failures.length} ${failures.length === 1 ? "chat" : "chats"} could not be ${actionLabel}`,
          describeTrashFailures(
            failures,
            successfulSelectedKeys.size > 0
              ? `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat was" : "chats were"} ${actionLabel}.`
              : undefined,
          ),
        );
      } else if (cancelled) {
        toast.info(action === "trash" ? "Move to Trash cancelled" : "Permanent deletion cancelled", {
          description: successfulSelectedKeys.size > 0
            ? `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat was" : "chats were"} ${actionLabel}.`
            : "No chats were changed.",
        });
      } else {
        toast.success(
          `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat" : "chats"} ${actionLabel}`,
        );
        clearSelection();
      }
    } catch (error) {
      showPersistentTrashError(
        errorMessage(
          error,
          action === "trash"
            ? "The selected chats could not be moved to Trash."
            : "The selected chats could not be permanently deleted.",
        ),
      );
    } finally {
      deleteCancelRequestedRef.current = false;
      setDeleteProgress(null);
      setSelectionBusyAction(null);
    }
  }, [
    activeKey,
    clearSelection,
    deleteCancelRequestedRef,
    gw,
    navigate,
    onNavigate,
    refetch,
    resetChat,
    setDeleteProgress,
    setDeleteSelectionOpen,
    setSelectedKeys,
    setSelectionBusyAction,
    verifiedSelectedChats,
  ]);

  return {
    moveSelectionToFolder,
    createFolderForSelection,
    beginSelectionMode,
    hideSelection,
    moveSelection,
    moveChatToProject,
    runDeleteSelection,
  };
}
