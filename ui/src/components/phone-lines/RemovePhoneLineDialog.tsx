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
import { phoneLineLabel, type PhoneLineSummary } from "@/lib/phone-lines";

/**
 * Remove asks first and says what removing does, as Revoke does on the
 * Webhooks page. Nothing is sent until the person confirms.
 */
export function RemovePhoneLineDialog({
  line,
  onCancel,
  onConfirm,
}: {
  line: PhoneLineSummary | null;
  onCancel: () => void;
  onConfirm: (line: PhoneLineSummary) => void;
}) {
  return (
    <AlertDialog
      open={line !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent data-assist-surface="Remove a phone line">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {line ? phoneLineLabel(line) : "this line"}?</AlertDialogTitle>
          <AlertDialogDescription>
            The line&rsquo;s key is revoked at once, so the provider&rsquo;s calls on it stop, and its webhook is
            dropped. The number stays with the provider; ask your agent to register the line again to use it here.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              if (line) onConfirm(line);
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            Remove line
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
