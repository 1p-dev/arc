/**
 * List: each child is an item. Vertical lists separate items with a 5 %
 * hairline, or, when the items are Cards, set each on its own light surface
 * with a small gap (a listed Card is a row card, Card.tsx); horizontal lists
 * scroll sideways without wrapping.
 */
import { Children } from "react";
import { ListedItems } from "./Card";
import { ALIGN_CSS, alignOf, type Align } from "./layout";
import { weightStyle, type ComponentProps } from "./types";

export interface ListProps {
  direction?: "vertical" | "horizontal";
  align?: Align;
}

export default function List({ children, direction, align, accessibility, weight, density }: ComponentProps<ListProps>) {
  const dir = direction === "horizontal" ? "horizontal" : "vertical";
  const a = alignOf(align);
  const items = Children.toArray(children);
  return (
    <ul
      className="uc-list" data-view="List"
      data-direction={dir}
      data-density={density}
      style={{ ...weightStyle(weight), alignItems: a ? ALIGN_CSS[a] : undefined }}
      aria-label={accessibility?.label}
    >
      <ListedItems>
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ListedItems>
    </ul>
  );
}
