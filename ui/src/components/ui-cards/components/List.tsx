/**
 * List: each child is an item. Vertical lists separate items with a 5 %
 * hairline, or, when the items are Cards, set each on its own light surface
 * with a small gap (a listed Card is a row card, Card.tsx); horizontal lists
 * scroll sideways without wrapping. An item with one link opens it from
 * anywhere on it (DECISIONS 90, row-link.ts).
 */
import { Children } from "react";
import { Listing } from "./Card";
import { ALIGN_CSS, alignOf, type Align } from "./layout";
import { useRowLinks } from "./row-link";
import { weightStyle, type ComponentProps } from "./types";

export interface ListProps {
  direction?: "vertical" | "horizontal";
  align?: Align;
}

export default function List({ children, direction, align, accessibility, weight, density }: ComponentProps<ListProps>) {
  const dir = direction === "horizontal" ? "horizontal" : "vertical";
  const a = alignOf(align);
  const items = Children.toArray(children);
  const links = useRowLinks();
  return (
    <ul
      {...links}
      className="uc-list" data-view="List"
      data-direction={dir}
      data-density={density}
      style={{ ...weightStyle(weight), alignItems: a ? ALIGN_CSS[a] : undefined }}
      aria-label={accessibility?.label}
    >
      <Listing as="list">
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </Listing>
    </ul>
  );
}
