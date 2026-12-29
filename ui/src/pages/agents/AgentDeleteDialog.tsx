import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Deleting an agent asks twice: what goes (with the choice to copy its files
 * to the default workspace first), then a last word that it cannot be undone.
 * The site's Dialog, so it wears the floating tier and traps focus.
 */
export function AgentDeleteDialog({
  step,
  name,
  agentId,
  moveFiles,
  deleting,
  onMoveFilesChange,
  onStepChange,
  onConfirm,
}: {
  step: 0 | 1 | 2;
  name: string;
  agentId: string;
  moveFiles: boolean;
  deleting: boolean;
  onMoveFilesChange: (value: boolean) => void;
  onStepChange: (step: 0 | 1 | 2) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={step !== 0} onOpenChange={(open) => { if (!open && !deleting) onStepChange(0); }}>
      <DialogContent className="max-w-md">
        {step === 1 ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden="true" />
                Delete agent &ldquo;{name}&rdquo;?
              </DialogTitle>
              <DialogDescription>This will permanently remove the agent and all associated data:</DialogDescription>
            </DialogHeader>
            <ul className="ml-4 list-disc space-y-1 text-sm text-muted-foreground">
              <li>Agent workspace and all files</li>
              <li>Session transcripts and chat history</li>
              <li>Fold project index (if attached)</li>
              <li>Connected cloud storage (Google Drive, etc.)</li>
              <li>Security group assignment</li>
            </ul>
            <p className="text-xs text-[hsl(var(--tone-warning-fg))]">
              The runtime will restart after deletion. The page will reload automatically.
            </p>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
              <Checkbox checked={moveFiles} onCheckedChange={(value) => onMoveFilesChange(value === true)} />
              Copy workspace files to default workspace before deleting
            </label>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" onClick={() => onStepChange(0)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" size="sm" className="h-8 text-xs" onClick={() => onStepChange(2)}>
                Continue
              </Button>
            </DialogFooter>
          </>
        ) : step === 2 ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base text-destructive">
                <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                This is irreversible
              </DialogTitle>
              <DialogDescription>
                You are about to permanently delete <span className="font-semibold text-foreground">{name}</span> ({agentId}).
              </DialogDescription>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              All data will be lost{moveFiles ? " (workspace files will be copied to the default workspace first)" : ""}. There is no way to recover this agent after deletion.
            </p>
            <p className="text-xs text-[hsl(var(--tone-warning-fg))]">The runtime will restart after this operation completes.</p>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" disabled={deleting} onClick={() => onStepChange(0)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" size="sm" className="h-8 gap-1.5 text-xs" disabled={deleting} onClick={onConfirm}>
                {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                {deleting ? "Deleting..." : "Yes, permanently delete"}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
