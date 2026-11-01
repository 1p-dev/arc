import { Button } from "@/components/ui/button";
import type { RemovedInheritedGroup } from "./inherited-row-options";

/**
 * "2 items from Northwind Holding removed · Show" at the foot of the list: the rows
 * this project stopped getting from one project above, folded into one line.
 * Show brings them back to following the level above.
 */
export function RemovedInheritedLine({
  group,
  updating,
  onShow,
}: {
  group: RemovedInheritedGroup;
  updating: boolean;
  onShow: () => void;
}) {
  const count = group.items.length === 1 ? "1 item" : `${group.items.length} items`;
  return (
    <div
      className="flex min-h-11 flex-wrap items-center gap-x-1.5 bg-muted/40 px-3 text-xs text-muted-foreground sm:min-h-10 sm:px-4"
      data-testid="removed-inherited-line"
    >
      {/* The spaces are for text and screen readers; the gap lays it out. */}
      <span>
        {count} from {group.originName} removed
      </span>{" "}
      <span aria-hidden="true">·</span>{" "}
      <Button
        type="button"
        variant="link"
        className="h-auto min-h-11 p-0 text-xs text-muted-foreground underline sm:min-h-0"
        disabled={updating}
        aria-label={`Show ${count} from ${group.originName}`}
        onClick={onShow}
      >
        Show
      </Button>
    </div>
  );
}
