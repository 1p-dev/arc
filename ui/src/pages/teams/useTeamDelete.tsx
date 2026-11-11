import { useCallback, useState, type ReactNode } from "react";
import { toast } from "sonner";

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
import type { Team } from "@/gateway/teamsApi";
import { useTeamActions } from "./team-queries";

/**
 * One confirm-and-delete for a team, shared by the Teams page and the team's
 * own page so both ask the same question in the same words, as flows do
 * (`pages/flows/useFlowDelete.tsx`). `onDeleted` decides where the operator lands.
 */
export function useTeamDelete({ onDeleted }: { onDeleted?: (team: Team) => void } = {}): {
  requestDelete: (team: Team) => void;
  deletingId: string | null;
  dialog: ReactNode;
} {
  const actions = useTeamActions();
  const [pending, setPending] = useState<Team | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const confirm = useCallback(
    async (team: Team) => {
      setDeletingId(team.id);
      try {
        await actions.remove(team.id);
        toast.success(`Deleted "${team.name}"`);
        onDeleted?.(team);
      } catch (cause) {
        toast.error(`Couldn't delete "${team.name}"`, {
          description: cause instanceof Error ? cause.message : undefined,
          duration: Infinity,
        });
      } finally {
        setDeletingId(null);
      }
    },
    [actions, onDeleted],
  );

  const dialog = (
    <AlertDialog open={pending !== null} onOpenChange={(open) => { if (!open) setPending(null); }}>
      <AlertDialogContent data-assist-surface="Delete team">
        <AlertDialogHeader>
          <AlertDialogTitle>{pending ? `Delete "${pending.name}"?` : "Delete team?"}</AlertDialogTitle>
          <AlertDialogDescription>
            This deletes the team and what it says each member is for. The agents themselves stay, with
            their chats and files, and so do any other teams they are in. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => {
              const team = pending;
              setPending(null);
              if (team) void confirm(team);
            }}
          >
            Delete team
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { requestDelete: setPending, deletingId, dialog };
}
