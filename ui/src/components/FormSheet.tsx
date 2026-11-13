import { Fragment, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Sheet, SheetContent, SheetFooter } from "@/components/ui/sheet";

/** What the frame needs to know of the form inside it, written by the form on each render. */
export type SheetGuard = { dirty: boolean; saving: boolean };

/**
 * The frame of a form sheet (the Teams page's sheets, Add existing on the
 * project empty states), in the form of the contact sheet and the scheduled
 * job sheet: from the right, full width on a phone. Each opening
 * draws its form afresh from what is on screen then, so nothing typed in a
 * cancelled sheet comes back. While a save is on its way the sheet stays put;
 * while it holds a change, a press outside does not close it (Cancel, the
 * cross and Escape do, and write nothing). Closing puts focus back where the
 * sheet was opened from, or where `returnFocus` says when that has gone.
 */
export function FormSheet({
  open,
  onOpenChange,
  surface,
  returnFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The help panel's name for the sheet: "New team", "Edit member". */
  surface: string;
  returnFocus?: () => HTMLElement | null | undefined;
  children: (guard: MutableRefObject<SheetGuard>) => ReactNode;
}) {
  const guard = useRef<SheetGuard>({ dirty: false, saving: false });
  // Derived at render (ui/AGENTS.md): an opening's fresh form is in the same paint as the sheet.
  const [opening, setOpening] = useState<{ open: boolean; count: number; opener: Element | null }>({
    open,
    count: 0,
    opener: null,
  });
  if (opening.open !== open) {
    setOpening({ open, count: open ? opening.count + 1 : opening.count, opener: open ? document.activeElement : opening.opener });
  }

  return (
    <Sheet open={open} onOpenChange={(next) => { if (next || !guard.current.saving) onOpenChange(next); }}>
      <SheetContent
        side="right"
        className="w-full overflow-y-auto sm:max-w-md"
        data-assist-surface={surface}
        onInteractOutside={(event) => { if (guard.current.dirty || guard.current.saving) event.preventDefault(); }}
        onCloseAutoFocus={(event) => {
          // No trigger holds the sheet, so Radix has nowhere to put focus back. The page body is
          // no place to return to: a click that does not focus what it pressed (Safari) leaves it there.
          event.preventDefault();
          const opener = opening.opener;
          const target = opener instanceof HTMLElement && opener.isConnected && opener !== opener.ownerDocument.body
            ? opener
            : returnFocus?.();
          if (target?.isConnected) target.focus();
        }}
      >
        <Fragment key={opening.count}>{children(guard)}</Fragment>
      </SheetContent>
    </Sheet>
  );
}

/**
 * A sheet's foot: a refusal that names no field, then Cancel and the save
 * button at the right, with anything else (Remove from team) at the left.
 */
export function FormSheetFoot({
  refusal,
  start,
  saving,
  canSave,
  saveLabel,
  onCancel,
}: {
  /** A sentence, or for several refusals at once (Add existing) a list of them. */
  refusal: ReactNode;
  start?: ReactNode;
  saving: boolean;
  canSave: boolean;
  saveLabel: string;
  onCancel: () => void;
}) {
  return (
    <>
      {/* Mounted empty first, so a screen reader hears the sentence when it arrives. */}
      <div aria-live="polite" className="mt-6">
        {refusal ? (
          <Notice tone="danger" accent>
            <NoticeText>{refusal}</NoticeText>
          </Notice>
        ) : null}
      </div>
      <SheetFooter className="mt-4 gap-2 border-t border-border pt-4 sm:gap-2">
        {start ? <div className="sm:mr-auto">{start}</div> : null}
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" className="gap-1.5" disabled={!canSave || saving}>
          {saving ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : null}
          {saveLabel}
        </Button>
      </SheetFooter>
    </>
  );
}
