import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { isToastPress } from "@/components/ui/sonner";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { cn } from "@/lib/utils";

/** What a readout's row does when pressed. */
export type BellReadoutOpen =
  /** Its own panel, drawn in the sheet's place with a way back to the notifications (one nested level). */
  | { kind: "panel"; render: (dismiss: () => void) => ReactNode; onOpenChange?: (open: boolean) => void }
  /** The page its figure comes from; the sheet closes. */
  | { kind: "page"; to: string }
  /** A sheet of its own, which replaces this one (notes). */
  | { kind: "action"; run: () => void }
  /** An agent's widget with nothing but its own control, shown at the row's end. */
  | { kind: "control"; node: ReactNode };

/** One of the corner's readouts as a row of the bell's sheet. */
export interface BellReadout {
  key: string;
  label: string;
  icon: LucideIcon;
  /** The figure beside the label ("3 ok", "2.1 GB · 30%", "2 active"); null while there is none. */
  value: string | null;
  /** The readout's alert, the red its desktop segment fills with: the row's glyph and figure turn red. */
  alarm: boolean;
  open: BellReadoutOpen;
}

/** What the corner's readouts give the bell on a phone, where they leave the top row for its sheet. */
export interface BellStatus {
  /** Their alerts: a red dot on the Inbox icon while they last, as the segments are red, never added to its count. */
  alarms: number;
  /** Changes with the alerts, so a new one shakes and rings the bell again. */
  attentionKey: string;
  /** Whether an alert is new and unseen, which shakes and rings the bell three times (B50). */
  animate: boolean;
  /** Their rows, under the notifications. */
  readouts: readonly BellReadout[];
  /** Told when the sheet opens and closes, so a figure only its row shows is fetched only while it is in view. */
  onSheetOpenChange?: (open: boolean) => void;
}

export interface BellSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The bell, the same button as on a desktop. */
  trigger: ReactElement;
  /** The sheet's name for a screen reader; the inbox's own header shows it. */
  title: string;
  /** The inbox's header and its sound row, above the list. */
  head: ReactNode;
  /** The notifications, which scroll. */
  children: ReactNode;
  readouts: readonly BellReadout[];
  onSheetOpenChange?: (open: boolean) => void;
  /**
   * True when the child owns its own scrolling inside a bounded 85% sheet (an open Inbox entry with a docked
   * message box): the sheet drops its outer scroll box and hides the Status rows until the list returns.
   */
  bounded?: boolean;
}

const ROW_CLASS =
  "relative flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left text-sm text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none";

/**
 * The bell's sheet on a phone (private-repo/1p/plans/mobile-shell/, section 04, "the bell"; Frank, 2026-11-15:
 * the status corner is the bell alone): the one sheet, holding the notifications as the desktop's panel does, then the
 * corner's readouts as rows below the last notification, in the same scroll. A readout with a panel of its own (provider status,
 * resources) opens it in the sheet's place, with a way back; one with a page opens the page; notes opens its own
 * sheet in this one's place. A swipe down, a press outside, Escape and the phone's Back close it (`Drawer`).
 */
export function BellSheet({ open, onOpenChange, trigger, title, head, children, readouts, onSheetOpenChange, bounded = false }: BellSheetProps) {
  const navigate = useNavigate();
  const [view, setView] = useState<string | null>(null);
  const shown = view === null || bounded ? null : (readouts.find((readout) => readout.key === view) ?? null);
  const panel = shown?.open.kind === "panel" ? shown.open : null;
  // The panel on show is told when it leaves, however it leaves: kept apart from `readouts`, since its readout can
  // drop out of them while it shows (provider status until the accounts are read again, resources gone stale).
  const leaving = useRef<((open: boolean) => void) | undefined>(undefined);

  const leavePanel = () => {
    // The readout's own callback from this render while it is still there, the one kept at the press once it is gone.
    (panel?.onOpenChange ?? leaving.current)?.(false);
    leaving.current = undefined;
    setView(null);
  };
  const change = (next: boolean) => {
    if (!next) leavePanel();
    onOpenChange(next);
  };
  // Closed by a choice in the notifications (which sets the inbox's own state), or its readout gone: back to the list.
  const stale = view !== null && (!open || panel === null);
  useEffect(() => {
    if (stale) leavePanel();
    // leavePanel reads a ref and sets state; it needs no dependency of its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale]);
  useEffect(() => {
    onSheetOpenChange?.(open);
  }, [open, onSheetOpenChange]);
  const close = () => change(false);
  const press = (readout: BellReadout) => {
    const action = readout.open;
    if (action.kind === "panel") {
      leaving.current = action.onOpenChange;
      setView(readout.key);
      action.onOpenChange?.(true);
      return;
    }
    if (action.kind === "control") return;
    close();
    if (action.kind === "page") navigate(action.to);
    else action.run();
  };

  return (
    <Drawer open={open} onOpenChange={change}>
      <DrawerTrigger asChild>{trigger}</DrawerTrigger>
      <DrawerContent
        data-bell-sheet={panel && shown ? shown.key : ""}
        aria-describedby={undefined}
        className={bounded ? "h-[85%]" : undefined}
        // A toast's press (the Inbox's Undo after Dismiss) is not a press outside the sheet: it stays open under it.
        onPointerDownOutside={(event) => {
          if (isToastPress(event.target)) event.preventDefault();
        }}
      >
        <DrawerTitle className="sr-only">{panel && shown ? shown.label : title}</DrawerTitle>
        {panel && shown ? (
          <>
            <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
              <button
                type="button"
                data-bell-sheet-back
                onClick={leavePanel}
                aria-label="Back to the notifications"
                className="relative flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                <ShellTouchReach />
              </button>
              <span className="text-sm font-semibold text-foreground">{shown.label}</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">{panel.render(close)}</div>
          </>
        ) : (
          <>
            <div className="shrink-0">{head}</div>
            {/* On the list, one scroll holds the Inbox's rows then the corner's readouts; while bounded (an open entry),
                the child owns its own scroll in a fixed-height column and the readouts return with the list. */}
            <div
              data-bell-sheet-body={bounded ? "bounded" : "scroll"}
              className={bounded ? "flex min-h-0 flex-1 flex-col" : "min-h-0 flex-1 overflow-y-auto overscroll-contain"}
            >
              {children}
              {!bounded && readouts.length > 0 ? (
                <section data-bell-sheet-status className="border-t border-border pb-1">
                  <h3 className="px-4 pb-1 pt-2.5 text-xs font-semibold text-muted-foreground">Status</h3>
                  {readouts.map((readout) => (
                    <BellReadoutRow key={readout.key} readout={readout} onPress={() => press(readout)} />
                  ))}
                </section>
              ) : null}
            </div>
          </>
        )}
      </DrawerContent>
    </Drawer>
  );
}

function BellReadoutRow({ readout, onPress }: { readout: BellReadout; onPress: () => void }) {
  const Icon = readout.icon;
  const inner = (
    <>
      <Icon
        className={cn("h-4 w-4 shrink-0", readout.alarm ? "text-destructive" : "text-muted-foreground")}
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1 truncate">{readout.label}</span>
      {readout.value ? (
        <span
          data-bell-readout-value
          className={cn("shrink-0 tabular-nums", readout.alarm ? "font-medium text-destructive" : "text-muted-foreground")}
        >
          {readout.value}
          {readout.alarm ? <span className="sr-only">, needs a look</span> : null}
        </span>
      ) : null}
    </>
  );
  if (readout.open.kind === "control") {
    return (
      <div data-bell-readout={readout.key} className={cn(ROW_CLASS, "hover:bg-transparent")}>
        {inner}
        <span className="shrink-0">{readout.open.node}</span>
      </div>
    );
  }
  return (
    <button type="button" data-bell-readout={readout.key} data-bell-readout-alarm={readout.alarm ? "" : undefined} onClick={onPress} className={ROW_CLASS}>
      {inner}
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}
