/**
 * The sortable list as the registry draws it: loaded the first time a card asks the person to put things in order,
 * since no recipe does and the cards chunk is held to its gate (host/gates/measure-chunk.mjs). While it loads, the
 * items are drawn in the list's own frame in their written order, numbered, with no grip to drag, so the card does not
 * jump when the list arrives; the grips and the help line come with it. Through the app's retry policy, as a list of
 * files is, so a chunk gone after a deploy does not take the card down.
 */
import { Children, Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ComponentProps } from "./props-b";
import type { SortableListProps } from "./SortableList";

const List = lazyWithRetry(() => import("./SortableList"));

export default function SortableList(props: ComponentProps<SortableListProps>) {
  return (
    <Suspense
      fallback={
        <div className="uc-sortable-wrap" data-loading="" aria-busy="true">
          <ul className="uc-sortable" aria-label={props.label}>
            {Children.map(props.children, (child, i) => (
              <li className="uc-sort-item">
                <span className="uc-sort-n uc-round" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="uc-sort-t">{child}</div>
              </li>
            ))}
          </ul>
        </div>
      }
    >
      <List {...props} />
    </Suspense>
  );
}
