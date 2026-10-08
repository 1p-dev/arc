/**
 * List: each child is an item. Vertical lists separate items with a 5 %
 * hairline; horizontal lists scroll sideways without wrapping.
 */
import { Children } from "react";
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
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}
