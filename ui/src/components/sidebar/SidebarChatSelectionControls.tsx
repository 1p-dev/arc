import { Archive, Folder, FolderInput, Loader2, Trash2, X } from "lucide-react";

import { FolderPicker } from "@/components/sidebar/FolderPicker";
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
  folders,
  selectedFolderId,
  moveChooserOpen,
  moveDestination,
  deleteSelectionOpen,
  deleteProgress,
  onHide,
  onMoveToFolder,
  onCreateFolder,
  onChooseMoveDestination,
  onMoveChooserOpenChange,
  onMoveConfirmationOpenChange,
  onConfirmMove,
  onDeleteSelectionOpenChange,
  onConfirmDelete,
  onCancelSelection,
  onCancelDeleteProgress,
}: {
  selectedCount: number;
  busyAction: SidebarSelectionBusyAction;
  projectsEnabled: boolean;
  destinationProjects: ProjectPickerItem[];
  folders: ChatFolder[];
  selectedFolderId: string | null | undefined;
  moveChooserOpen: boolean;
  moveDestination?: ProjectPickerItem;
  deleteSelectionOpen: boolean;
  deleteProgress: SidebarDeleteProgress | null;
  onHide: () => void;
  onMoveToFolder: (folderId: string | null) => void;
  onCreateFolder: (name: string) => string | null;
  onChooseMoveDestination: (projectId: string) => void;
  onMoveChooserOpenChange: (open: boolean) => void;
  onMoveConfirmationOpenChange: (open: boolean) => void;
  onConfirmMove: () => void;
  onDeleteSelectionOpenChange: (open: boolean) => void;
  onConfirmDelete: (action: "trash" | "purge") => void;
  onCancelSelection: () => void;
  onCancelDeleteProgress: () => void;
}) {
  const busy = busyAction !== null;
  const moveDisabled = (
    selectedCount === 0
    || busy
    || !projectsEnabled
    || destinationProjects.length === 0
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
          <FolderPicker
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
          />
          <ProjectPicker
            projects={destinationProjects}
            onChange={onChooseMoveDestination}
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

      <Dialog open={moveChooserOpen} onOpenChange={onMoveChooserOpenChange}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Move selected chats</DialogTitle>
            <DialogDescription>
              Choose the destination project for {selectedCount} selected {selectedCount === 1 ? "chat" : "chats"}.
            </DialogDescription>
          </DialogHeader>
          <ProjectPicker
            projects={destinationProjects}
            onChange={onChooseMoveDestination}
            placeholder="Choose destination project"
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onMoveChooserOpenChange(false)}>
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={moveDestination !== undefined}
        onOpenChange={onMoveConfirmationOpenChange}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move to {moveDestination?.name ?? "project"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Only the {selectedCount === 1 ? "selected chat" : `${selectedCount} selected chats`} will move. Linked chats, agents, permissions, workspaces, memories, jobs, flows and other resources stay where they are. The destination project’s context and skills will apply, and session-loaded skills will be cleared.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onConfirmMove}>
              Move to project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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

      <Dialog open={deleteProgress !== null}>
        <DialogContent
          className="max-w-sm gap-4 [&>button.absolute]:hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>
              {deleteProgress?.action === "purge" ? "Deleting chats" : "Moving chats to Trash"}
            </DialogTitle>
            <DialogDescription>
              {deleteProgress?.preparing
                ? "Checking the selected linked-chat trees before making changes."
                : deleteProgress?.cancelRequested
                  ? `Finishing “${deleteProgress.currentTitle}”. Remaining chats will not be changed.`
                  : `${deleteProgress?.completed ?? 0} of ${deleteProgress?.total ?? 0} complete. Processing “${deleteProgress?.currentTitle ?? "Untitled chat"}”. Keep this tab open.`}
            </DialogDescription>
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
              disabled={deleteProgress?.preparing || deleteProgress?.cancelRequested}
              onClick={onCancelDeleteProgress}
            >
              {deleteProgress?.cancelRequested ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Cancelling…
                </>
              ) : "Cancel after this chat"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
