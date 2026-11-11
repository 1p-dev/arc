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
 * Removing a member asks first, as removing an agent from a project does
 * (`ProjectContextPanel.tsx`): the notes written about what the agent is for
 * here go with it.
 */
export function RemoveMemberDialog({
  open,
  name,
  teamName,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  name: string;
  teamName: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <AlertDialogContent data-assist-surface="Remove member">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name} from {teamName}?</AlertDialogTitle>
          <AlertDialogDescription>
            What {name} is for in this team goes with it: its role, title, summary and description. Anyone who
            reports to it will report to no one. The agent itself stays.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-11">Keep in team</AlertDialogCancel>
          <AlertDialogAction
            className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={onConfirm}
          >
            Remove from team
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
