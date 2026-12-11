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
import type { PlayerOnePlanRemoveAsk } from "@/gateway/playerOnePlanRemove";

/**
 * Removing a Player One AI plan account (A-1201-11) asks once, in the runtime's own words: Player One AI may be the
 * only AI. Keep leaves it; Remove removes it, and nothing adds it back by itself (the Player One Provider card's
 * Use this plan can). The same shape as `DisconnectReferencesDialog`.
 */
export function PlayerOnePlanRemoveDialog({
  name,
  ask,
  onCancel,
  onConfirm,
}: {
  /** The plan account as the page names it ("Player One · Free trial"). */
  name: string;
  ask: PlayerOnePlanRemoveAsk | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent data-player-one-plan-remove>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
          <AlertDialogDescription>{ask?.message}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep</AlertDialogCancel>
          <AlertDialogAction onClick={() => onConfirm()}>Remove</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
