import { useEffect, useRef, useState } from "react";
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

const AUTO_OPEN_CONFIRM_DELAY_MS = 500;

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
  autoOpened = false,
  onConfirm,
}: BillingConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirmBlocked, setConfirmBlocked] = useState(Boolean(open && autoOpened));

  useEffect(() => {
    if (!open || !autoOpened) {
      setConfirmBlocked(false);
      return;
    }
    setConfirmBlocked(true);
    cancelRef.current?.focus();
    const timer = window.setTimeout(() => setConfirmBlocked(false), AUTO_OPEN_CONFIRM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [open, autoOpened]);

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onOpenAutoFocus={(event) => {
          if (autoOpened && cancelRef.current) {
            event.preventDefault();
            cancelRef.current.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{copy?.title ?? "Let Player One use this by itself?"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              {copy?.lead ? (
                <p className="font-medium text-foreground" data-billing-lead>
                  {copy.lead}
                </p>
              ) : null}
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
          <AlertDialogCancel ref={cancelRef}>{copy?.cancelLabel ?? "Keep it for when I pick it"}</AlertDialogCancel>
          <AlertDialogAction
            disabled={confirmBlocked}
            onClick={(event) => {
              if (confirmBlocked) {
                event.preventDefault();
                return;
              }
              onConfirm();
            }}
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
