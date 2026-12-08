import { TriangleAlert } from "lucide-react";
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
import { CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { cn } from "@/lib/utils";
import { PoolPayerFacts } from "./PoolPayerFacts";

/** What the operator is asked to confirm: a pool outside the project's allowed pools, for this chat. */
export type CrossPayerRequest = {
  poolName: string;
  payerSummary: string | null;
  projectName: string | null;
  /** The pools the project allows without asking, by name. */
  projectAllows: string[];
  appliesTo: string;
};

/**
 * The confirmation an operator's own pick of a pool outside the project's allowed pools raises (the plan's cross-payer
 * rule: switching pools changes whose accounts run and pay, so it is never silent). It names the pool, who pays, what
 * the project allows and what the pick covers, through `PoolPayerFacts`, the drawing the agent's `pool-assign` card
 * uses too. Nothing is written until Use is pressed; Cancel and Escape leave the chat as it was.
 */
export function CrossPayerPoolDialog({
  request,
  busy = false,
  onConfirm,
  onCancel,
}: {
  request: CrossPayerRequest | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog open={request !== null} onOpenChange={(open) => (!open && !busy ? onCancel() : undefined)}>
      <AlertDialogContent
        data-cross-payer-dialog
        className="relative overflow-hidden before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-[hsl(var(--tone-warning))]"
      >
        {request ? (
          <>
            <AlertDialogHeader>
              <div className="flex items-start gap-3 text-left">
                <span
                  aria-hidden
                  className={cn("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]", CHIP_WARN)}
                >
                  <TriangleAlert className="h-5 w-5" />
                </span>
                <div className="min-w-0 space-y-1">
                  <AlertDialogTitle className="text-base leading-6">
                    Use {request.poolName} outside {request.projectName ? `${request.projectName}'s` : "this project's"}{" "}
                    allowed pools?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    Switching pools changes whose accounts run and pay for turns in this scope.
                  </AlertDialogDescription>
                </div>
              </div>
            </AlertDialogHeader>
            <PoolPayerFacts
              poolName={request.poolName}
              payerSummary={request.payerSummary}
              projectName={request.projectName}
              projectAllows={request.projectAllows}
              appliesTo={request.appliesTo}
            />
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} data-cross-payer-cancel>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                data-cross-payer-confirm
                onClick={(event) => {
                  // Keep the dialog up until the write answers: a failed write must not look like a made choice.
                  event.preventDefault();
                  onConfirm();
                }}
              >
                Use {request.poolName}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
