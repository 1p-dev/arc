import type { ReactNode } from "react";
import { Check, Loader2, Unplug } from "lucide-react";

import { Button } from "@/components/ui/button";

/** Compact on a desk, a full touch target on a phone, as every control in the page's toolbars. */
const BULK_BUTTON_CLASS = "min-h-11 px-2 text-xs sm:h-8 sm:min-h-8";

/**
 * What acts on a table's rows in bulk: the first row of the table's own card
 * (the card's hairline parts it from the rows), a row of fixed height that is
 * there whether or not anything is ticked.
 * Select loaded is always in it, because without it there is no selection to
 * act on. Everything else shows only while something is ticked: how many,
 * Clear selected, and at the far end the table's own actions (`children`).
 *
 * It is a row of the card and not part of the search row above it for one
 * reason. Ticking the first row used to grow the group at the end of the
 * toolbar, which wrapped under the search on any window short of very wide
 * and pushed the list down 40px, so the next press landed on the wrong row.
 * A row that already exists changes its words and moves nothing.
 */
export function ProjectSelectionControls({
  selectedCount,
  canSelectLoaded,
  onSelectLoaded,
  onClear,
  children,
}: {
  selectedCount: number;
  canSelectLoaded: boolean;
  onSelectLoaded: () => void;
  onClear: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      data-testid="project-selection-controls"
      className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 py-1 sm:min-h-11 sm:px-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={BULK_BUTTON_CLASS}
          disabled={!canSelectLoaded}
          onClick={onSelectLoaded}
        >
          Select loaded
        </Button>
        {selectedCount > 0 ? (
          <>
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground" aria-live="polite">
              {selectedCount} selected
            </span>
            <Button type="button" size="sm" variant="ghost" className={BULK_BUTTON_CLASS} onClick={onClear}>
              Clear selected
            </Button>
          </>
        ) : null}
      </div>
      {selectedCount > 0 ? children : null}
    </div>
  );
}

/** The table's own actions on what is ticked: put it in the project, or take it out. */
export function ProjectSelectionActions({
  pendingAction,
  addLabel = "Add selected",
  onAdd,
  addDisabled,
  onRemove,
  removeDisabled,
}: {
  /** The change being applied, said while it runs. */
  pendingAction: string | null;
  addLabel?: string;
  onAdd: () => void;
  addDisabled: boolean;
  /** Left out where a table cannot take a row out of the project. */
  onRemove?: () => void;
  removeDisabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="project-selection-actions">
      {pendingAction ? (
        <span className="flex min-h-11 items-center gap-1.5 text-xs text-muted-foreground sm:min-h-8" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Applying {pendingAction}…
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 gap-1.5 sm:flex-none">
        <Button
          type="button"
          size="sm"
          className={`${BULK_BUTTON_CLASS} flex-1 px-3 sm:flex-none`}
          disabled={addDisabled}
          onClick={onAdd}
        >
          <Check className="h-3.5 w-3.5" />
          {addLabel}
        </Button>
        {onRemove ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={`${BULK_BUTTON_CLASS} flex-1 px-3 text-destructive hover:text-destructive sm:flex-none`}
            disabled={removeDisabled}
            onClick={onRemove}
          >
            <Unplug className="h-3.5 w-3.5" />
            Remove selected
          </Button>
        ) : null}
      </div>
    </div>
  );
}
