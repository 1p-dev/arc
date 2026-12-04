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
import { BillingChip } from "./BillingChip";
import type { BillingConfirmDialogProps } from "./types";

function usesLine(uses: BillingConfirmDialogProps["uses"]): string {
  return uses.map((use) => (use.count === undefined ? use.label : `${use.count} ${use.label}`)).join(", ");
}

/**
 * The one yes for anything that can add to a bill (section 05). It says who
 * bills and what Player One may then use the account or model for on its own,
 * in counts, and nothing is written until the operator confirms. The same
 * from every page; a page that cannot bill never opens it.
 */
export function BillingConfirmDialog({
  open,
  onOpenChange,
  biller,
  phrase,
  uses,
  confirmLabel = "Use it automatically",
  copy,
  onConfirm,
}: BillingConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy?.title ?? "Let Player One use this by itself?"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              <p>
                {copy?.intro ??
                  (phrase === "plan_can_cost_extra"
                    ? `${biller} can charge extra beyond your plan. Once allowed, Player One may use it automatically even when paid extra usage applies.`
                    : `${biller} bills for this. Once it is on, Player One may use it without asking, and each use is charged to you.`)}
              </p>
              <p className="flex flex-wrap items-center gap-2 text-foreground" data-billing-uses>
                <BillingChip phrase={phrase} />
                <span>{usesLine(uses)}</span>
              </p>
              <p>{copy?.outro ?? "Switch it off here at any time. What is already charged stays charged."}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{copy?.cancelLabel ?? "Keep it for when I pick it"}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
