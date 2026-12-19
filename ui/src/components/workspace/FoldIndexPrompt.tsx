import { useState } from "react";
import { Brain, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useFoldApi } from "@/gateway/foldApi";
import { Button } from "@/components/ui/button";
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

/**
 * The Knowledge tab's way to index a Workspace that has no Fold source.
 *
 * Project defaults and standalone Workspaces start unindexed on purpose, and
 * indexing one is the operator's choice (planning ruling of 2026-07-22). The
 * button was removed on 2026-07-30 while the skills still sent operators here,
 * so nobody could index a project Workspace; it is back, behind a confirmation
 * that says what indexing costs. `fold.attach` names the project after the
 * Workspace and starts indexing.
 */
export default function FoldIndexPrompt({
  workspaceId,
  workspaceName,
  onIndexed,
}: {
  workspaceId: string;
  workspaceName: string;
  onIndexed: () => void;
}) {
  const api = useFoldApi();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const index = async () => {
    setBusy(true);
    try {
      // The dialog below has told the operator Fold reads every file, so the
      // attach queues that first index rather than waiting for a change.
      const project = await api.attachWorkspace({ workspaceId, initialIndex: true });
      toast.success(`Indexing "${project.name}".`);
      setOpen(false);
      onIndexed();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not index this workspace.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="flex-1 min-w-[12rem] text-xs text-muted-foreground">
        Not indexed. Index this workspace so agents can find its files by meaning.
      </p>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Brain className="mr-1.5 h-3.5 w-3.5 text-brand-icon" aria-hidden="true" />
        Index this workspace
      </Button>
      <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <AlertDialogContent data-assist-surface="Index workspace with Fold">
          <AlertDialogHeader>
            <AlertDialogTitle>Index {workspaceName}?</AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <span className="block">
                Fold reads every file in this workspace so agents can search it by meaning. Files
                added or changed later are indexed as they arrive.
              </span>
              <span className="block">
                Indexing analyses each file, which uses tokens in proportion to the workspace's size.
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void index()} disabled={busy}>
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              Index workspace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
