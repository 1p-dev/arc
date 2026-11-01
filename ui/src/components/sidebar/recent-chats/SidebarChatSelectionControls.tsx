import { useCallback, useEffect, useState } from "react";
import { Archive, Folder, FolderInput, Loader2, Minus, Trash2, X } from "lucide-react";

import { FolderPicker } from "@/components/sidebar/recent-chats/FolderPicker";
import { ProjectPicker, type ProjectPickerItem } from "@/components/ProjectPicker";
import type { ChatFolder } from "@/hooks/useChatFolders";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { useMinimisedBulkProgressToast } from "@/components/MinimisedBulkProgress";

export type SidebarSelectionBusyAction = "hide" | "move" | "trash" | "purge" | null;

export type SidebarDeleteProgress = {
  action: "trash" | "purge";
  completed: number;
  total: number;
  currentTitle: string;
  cancelRequested: boolean;
  preparing: boolean;
};

export function SidebarChatSelectionControls({
  selectedCount,
  busyAction,
  projectsEnabled,
  destinationProjects,
  excludeProjectIds,
  projectOrganisation = true,
  folders,
  selectedFolderId,
  deleteSelectionOpen,
  deleteProgress,
  onHide,
  onMoveToFolder,
  onCreateFolder,
  onMoveToProject,
  onDeleteSelectionOpenChange,
  onConfirmDelete,
  onCancelSelection,
  onCancelDeleteProgress,
}: {
  selectedCount: number;
  busyAction: SidebarSelectionBusyAction;
  projectsEnabled: boolean;
  destinationProjects: ProjectPickerItem[];
  /** Projects the chats are already in: left out of the picker, with their parents and sub-projects kept in place. */
  excludeProjectIds?: string[];
  projectOrganisation?: boolean;
  folders: ChatFolder[];
  selectedFolderId: string | null | undefined;
  deleteSelectionOpen: boolean;
  deleteProgress: SidebarDeleteProgress | null;
  onHide: () => void;
  onMoveToFolder: (folderId: string | null) => void;
  onCreateFolder: (name: string) => string | null;
  onMoveToProject: (projectId: string) => void;
  onDeleteSelectionOpenChange: (open: boolean) => void;
  onConfirmDelete: (action: "trash" | "purge") => void;
  onCancelSelection: () => void;
  onCancelDeleteProgress: () => void;
}) {
  const busy = busyAction !== null;
  // Folded down rather than dismissed: the run keeps going and stays
  // cancellable from the toast. Reset when a new run starts so the next delete
  // opens in front of the operator rather than silently in the corner.
  const [progressMinimised, setProgressMinimised] = useState(false);
  const running = deleteProgress !== null;
  useEffect(() => {
    if (!running) setProgressMinimised(false);
  }, [running]);
  const restoreProgress = useCallback(() => setProgressMinimised(false), []);

  useMinimisedBulkProgressToast(
    "sidebar-chat-delete-progress",
    deleteProgress && progressMinimised
      ? {
          title: deleteProgress.action === "purge" ? "Deleting chats" : "Moving chats to Trash",
          destructive: deleteProgress.action === "purge",
          completed: deleteProgress.completed,
          total: deleteProgress.total,
          cancelRequested: deleteProgress.cancelRequested,
          preparing: deleteProgress.preparing,
        }
      : null,
    restoreProgress,
  );
  const moveDisabled = (
    selectedCount === 0
    || busy
    || !projectsEnabled
    || !destinationProjects.some((project) => !excludeProjectIds?.includes(project.id))
  );

  return (
    <>
      <div className="sticky top-0 z-20 h-11 bg-sidebar pl-3 pr-1 py-0.5">
        <div className="flex h-10 min-w-0 items-center gap-0.5 rounded-l-full border border-sidebar-border bg-sidebar-accent px-1.5 shadow-sm">
          <span
            className="min-w-0 flex-1 truncate pl-1 text-[11px] font-medium tabular-nums text-sidebar-foreground"
            aria-live="polite"
          >
            {selectedCount} selected
          </span>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0"
            disabled={selectedCount === 0 || busy}
            onClick={onHide}
            aria-label="Hide selected chats"
            title="Hide"
          >
            {busyAction === "hide"
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
              : <Archive className="h-3.5 w-3.5" />}
          </Button>
          {projectOrganisation ? <FolderPicker
            folders={folders}
            value={selectedFolderId}
            onChange={onMoveToFolder}
            onCreate={onCreateFolder}
            disabled={selectedCount === 0 || busy}
            trigger={(
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-8 w-8 shrink-0"
                disabled={selectedCount === 0 || busy}
                aria-label="Move selected chats to a folder"
                title="Move to folder"
              >
                <Folder className="h-3.5 w-3.5" />
              </Button>
            )}
          /> : null}
          <ProjectPicker
            projects={destinationProjects}
            excludeIds={excludeProjectIds}
            onChange={onMoveToProject}
            disabled={moveDisabled}
            placeholder="Move selected chats to a project"
            trigger={(
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-8 w-8 shrink-0"
                disabled={moveDisabled}
                aria-label="Move selected chats to a project"
                title="Move to project"
              >
                {busyAction === "move"
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <FolderInput className="h-3.5 w-3.5" />}
              </Button>
            )}
          />
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={selectedCount === 0 || busy}
            onClick={() => onDeleteSelectionOpenChange(true)}
            aria-label="Delete selected chats"
            title="Delete"
          >
            {busyAction === "trash" || busyAction === "purge"
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
              : <Trash2 className="h-3.5 w-3.5" />}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 shrink-0 gap-1 px-1.5 text-[11px]"
            disabled={busy}
            onClick={onCancelSelection}
          >
            <X className="h-3.5 w-3.5" />
            Cancel
          </Button>
        </div>
      </div>

      <AlertDialog open={deleteSelectionOpen} onOpenChange={onDeleteSelectionOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete {selectedCount} selected {selectedCount === 1 ? "chat" : "chats"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Every linked child chat in each selected tree is included. Move the complete trees to Trash so they can be restored later, or delete them permanently.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onConfirmDelete("purge")}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete permanently
            </AlertDialogAction>
            <AlertDialogAction onClick={() => onConfirmDelete("trash")}>
              Move to Trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={deleteProgress !== null && !progressMinimised} onOpenChange={(open) => { if (!open) setProgressMinimised(true); }}>
        <DialogContent
          className="max-w-sm gap-4 [&>button.absolute]:hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogHeader className="relative pr-9">
            <DialogTitle>
              {deleteProgress?.action === "purge" ? "Deleting chats" : "Moving chats to Trash"}
            </DialogTitle>
            {/* Deliberately no per-chat title -- see TrashActionContext, which
                had the same bug: naming the chat in flight re-wrapped this
                paragraph on every one, resizing the dialog and moving the
                Cancel button out from under the pointer. The count and the bar
                are the state worth showing. */}
            <DialogDescription className="min-h-10">
              {deleteProgress?.preparing
                ? "Checking the selected linked-chat trees before making changes."
                : deleteProgress?.cancelRequested
                  ? "Finishing the current chat. Remaining chats will not be changed."
                  : `${deleteProgress?.completed ?? 0} of ${deleteProgress?.total ?? 0} complete. Keep this tab open.`}
            </DialogDescription>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute -right-1 -top-1 h-8 w-8 text-muted-foreground"
              aria-label="Minimise progress"
              title="Minimise"
              onClick={() => setProgressMinimised(true)}
            >
              <Minus className="h-4 w-4" />
            </Button>
          </DialogHeader>
          <div className="space-y-2">
            <Progress
              value={
                deleteProgress && !deleteProgress.preparing && deleteProgress.total > 0
                  ? (deleteProgress.completed / deleteProgress.total) * 100
                  : 0
              }
              className={`h-2 ${
                deleteProgress?.action === "purge" ? "[&>div]:bg-destructive" : ""
              }`}
              aria-label={deleteProgress?.action === "purge" ? "Deleting chats" : "Moving chats to Trash"}
            />
            <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
              <span>
                {deleteProgress?.preparing
                  ? "Preparing"
                  : deleteProgress?.cancelRequested
                    ? "Cancelling after this chat"
                    : "In progress"}
              </span>
              {!deleteProgress?.preparing
                ? <span>{deleteProgress?.completed ?? 0}/{deleteProgress?.total ?? 0}</span>
                : null}
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              // Fixed width so pressing it does not resize the button under
              // the pointer as the label becomes "Cancelling…".
              className="w-28"
              disabled={deleteProgress?.preparing || deleteProgress?.cancelRequested}
              onClick={onCancelDeleteProgress}
            >
              {deleteProgress?.cancelRequested ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Cancelling…
                </>
              ) : "Cancel"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
