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
import type { WebhookEntry } from "./webhook-entries";

/** What revoking does to this kind, in a sentence. */
function consequence(entry: WebhookEntry): string {
  if (entry.kind === "one_shot") return "Anything posted to its address from now on is answered with Not found (404).";
  if (entry.kind === "consumer") {
    return "It stops working until the part of Player One that made it registers it again.";
  }
  return "Anything posted to its address from now on is no longer handled. To use it again, ask your agent for a new one.";
}

/**
 * Revoke asks first, saying what revoking this kind of webhook does, as
 * Remove does on Phone lines. Nothing is sent until the person confirms.
 */
export function RevokeWebhookDialog({
  entry,
  busy,
  onCancel,
  onConfirm,
}: {
  entry: WebhookEntry | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (entry: WebhookEntry) => void;
}) {
  return (
    <AlertDialog
      open={entry !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent data-assist-surface="Revoke a webhook">
        <AlertDialogHeader>
          <AlertDialogTitle>Revoke {entry?.name ?? "this webhook"}?</AlertDialogTitle>
          <AlertDialogDescription>{entry ? consequence(entry) : null}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              if (entry) onConfirm(entry);
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            Revoke webhook
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
