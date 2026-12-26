import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ROUTER_PAUSE_WORDS } from "./limit-reset-words";
import { LimitResetFacts, type LimitResetTerms } from "./LimitResetFacts";

/**
 * The operator's yes before a reset is used. It stays open while the request is out, with its button off, and can be
 * closed meanwhile: the attempt goes on and the window shows how it ended.
 */
export function UseLimitResetDialog({
  terms,
  refillDayStays,
  using,
  now,
  onConfirm,
  onClose,
}: {
  terms: LimitResetTerms;
  refillDayStays?: string;
  using: boolean;
  now: number;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <AlertDialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <AlertDialogContent data-use-limit-reset>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Use this reset on ${terms.accountName}?`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              <LimitResetFacts terms={terms} now={now} />
              <p>
                <span className="font-medium text-foreground">This can't be undone.</span>
                {refillDayStays ? ` ${refillDayStays}` : null}
                {terms.behindRouter ? ` ${ROUTER_PAUSE_WORDS}` : null}
                {using ? " Using it can take about a minute." : null}
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{using ? "Close" : "Cancel"}</AlertDialogCancel>
          <Button type="button" disabled={using} aria-busy={using || undefined} onClick={onConfirm}>
            {using ? "Using reset…" : "Use reset"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
