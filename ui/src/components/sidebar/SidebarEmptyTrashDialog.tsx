import { useCallback, useContext, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useProject } from "@/contexts/ProjectContext";
import { GatewayContext } from "@/gateway/store";
import { listAllTrashedChats, permanentlyDeleteChat, trashSubtreeRoots } from "@/lib/chat-trash";
import { describeTrashFailures, errorMessage, showPersistentTrashError, type TrashOperationFailure } from "@/lib/trash-notifications";

export interface SidebarEmptyTrashDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trashCount: number;
}

/** The question "Empty Trash" asks, from Trash's right-click menu at the sidebar's foot, and what a yes does. */
export function SidebarEmptyTrashDialog({ open, onOpenChange, trashCount }: SidebarEmptyTrashDialogProps) {
  const gateway = useContext(GatewayContext);
  const { scopeProjectId } = useProject();
  const [emptyingTrash, setEmptyingTrash] = useState(false);

  // Empties what the badge counts: the scoped project's Trash, or every
  // project's under All projects. The dialog quotes that same count.
  const emptyTrash = useCallback(async () => {
    setEmptyingTrash(true);
    let removed = 0;
    const failed = new Map<string, TrashOperationFailure>();
    try {
      const snapshot = await listAllTrashedChats(
        gateway,
        scopeProjectId ? { projectId: scopeProjectId } : {},
      );
      for (const chat of trashSubtreeRoots(snapshot.sessions)) {
        try {
          removed += await permanentlyDeleteChat(gateway, chat);
        } catch (error) {
          failed.set(chat.sessionKey, {
            title: chatTitleOrDefault(chat.title),
            message: errorMessage(error, "The chat could not be permanently deleted."),
          });
        }
      }
      if (failed.size > 0) {
        const failures = [...failed.values()];
        showPersistentTrashError(
          `${failed.size} ${failed.size === 1 ? "chat" : "chats"} could not be permanently deleted`,
          describeTrashFailures(
            failures,
            removed > 0 ? `${removed} ${removed === 1 ? "chat was" : "chats were"} permanently deleted.` : undefined,
          ),
        );
      } else {
        toast.success(removed === 1 ? "Trash emptied: 1 chat deleted" : `Trash emptied: ${removed} chats deleted`);
      }
    } catch (error) {
      showPersistentTrashError(errorMessage(error, "Trash could not be emptied."));
    } finally {
      setEmptyingTrash(false);
      onOpenChange(false);
    }
  }, [gateway, onOpenChange, scopeProjectId]);

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!emptyingTrash) onOpenChange(next); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Empty Trash now?</AlertDialogTitle>
          <AlertDialogDescription>
            This will permanently delete {trashCount} {trashCount === 1 ? "chat" : "chats"}, including their session records, links and transcript files. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={emptyingTrash}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={emptyingTrash}
            onClick={(event) => {
              event.preventDefault();
              void emptyTrash();
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {emptyingTrash ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {emptyingTrash ? "Emptying Trash…" : "Empty Trash now"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
