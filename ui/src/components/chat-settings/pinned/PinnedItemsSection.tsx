import { useId, type ReactNode, type Ref } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { cn } from "@/lib/utils";
import type { PinnedItem } from "./pins-answer";
import { PinnedItemRow } from "./PinnedItemRow";

/**
 * A group of pinned items, as the house's settings group (ui-design): a heading with the count beside it and one
 * line under it, then the rows on one surface. With no rows it says so on the same surface, when it has words for
 * that; a group with nothing to say when empty is left out by the tab.
 */
export function PinnedItemsSection({
  title,
  description,
  items,
  empty,
  sessionKey,
  readOnly,
  busy,
  listRef,
  onTogglePreCompaction,
  onRemove,
  children,
}: {
  title: string;
  description: string;
  items: readonly PinnedItem[];
  empty?: string;
  sessionKey: string;
  readOnly: boolean;
  busy: boolean;
  listRef?: Ref<HTMLUListElement>;
  onTogglePreCompaction: (item: PinnedItem, enabled: boolean) => void;
  onRemove: (item: PinnedItem) => void;
  /** What follows the rows inside the section, with no gap of its own: the status of the last change. */
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <SubsectionHeader
        headingId={headingId}
        title={title}
        note={<span data-pinned-count>{items.length}</span>}
        description={description}
      />
      {items.length > 0 ? (
        <ul ref={listRef} aria-labelledby={headingId} className={cn("mt-3", SECTION_LIST_CLASS)}>
          {items.map((item) => (
            <PinnedItemRow
              key={item.id}
              item={item}
              sessionKey={sessionKey}
              readOnly={readOnly}
              busy={busy}
              onTogglePreCompaction={onTogglePreCompaction}
              onRemove={onRemove}
            />
          ))}
        </ul>
      ) : empty ? (
        <div className={cn("mt-3", SECTION_LIST_CLASS)}>
          {/* Focus comes here when the last row is removed (the page), so the keyboard is not dropped. */}
          <p data-pinned-empty tabIndex={-1} className="px-5 py-3 text-sm text-muted-foreground focus-visible:outline-offset-[-2px]">
            {empty}
          </p>
        </div>
      ) : null}
      {children}
    </section>
  );
}
