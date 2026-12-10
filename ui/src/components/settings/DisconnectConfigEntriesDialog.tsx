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
import type { DisconnectConfigEntriesAsk } from "@/gateway/disconnectConfigEntries";

/**
 * Disconnecting a provider that has `1p.json` entries (`models.providers.<id>`, `auth.profiles.*`, `auth.order.*`)
 * asks once, naming each exact `1p.json` entry that will be removed (T-1209). Keep leaves everything unchanged;
 * Disconnect and remove re-sends the removal with `confirmConfigEntries`.
 */
export function DisconnectConfigEntriesDialog({
  name,
  ask,
  onCancel,
  onConfirm,
}: {
  /** The connection or account as the page names it. */
  name: string;
  ask: DisconnectConfigEntriesAsk | null;
  onCancel: () => void;
  onConfirm: (configEntries: string[]) => void;
}) {
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent data-disconnect-config-entries>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            Disconnect {name} and remove 1p.json entries?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left [overflow-wrap:anywhere]">
              <p>Disconnecting removes these entries from 1p.json so the provider does not come back:</p>
              <ul className="list-disc space-y-1 pl-5 font-mono text-xs text-foreground" data-disconnect-config-list>
                {(ask?.configEntries ?? []).map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep</AlertDialogCancel>
          <AlertDialogAction onClick={() => ask && onConfirm(ask.configEntries)}>
            Disconnect and remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
