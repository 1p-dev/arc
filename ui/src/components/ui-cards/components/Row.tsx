/**
 * Row: children left to right, wrapping onto new lines when the container is
 * too narrow (buttons may wrap onto their own row on a phone). `justify` and
 * `align` are the standard A2UI names mapped to flexbox. Children repeated
 * over a list, or written out alike (all Cards, or all of one shape), are items,
 * each opening its one link (DECISIONS 90, row-link.ts).
 */
import { ALIGN_CSS, JUSTIFY_CSS, alignOf, justifyOf, type Align, type Justify } from "./layout";
import { useRowLinks } from "./row-link";
import { weightStyle, type ComponentProps } from "./types";

export interface RowProps {
  justify?: Justify;
  align?: Align;
  /** Set by the host when the children are items (repeated, or written out alike): each opens its one link (DECISIONS 90). */
  items?: boolean;
}

export default function Row({ children, justify, align, items, accessibility, weight, density }: ComponentProps<RowProps>) {
  const links = useRowLinks(items === true);
  const j = justifyOf(justify);
  const a = alignOf(align);
  return (
    <div
      {...links}
      className="uc-row" data-view="Row"
      data-density={density}
      data-justify={j}
      style={{
        ...weightStyle(weight),
        justifyContent: j ? JUSTIFY_CSS[j] : undefined,
        alignItems: a ? ALIGN_CSS[a] : undefined,
      }}
      aria-label={accessibility?.label}
      role={accessibility?.label ? "group" : undefined}
    >
      {children}
    </div>
  );
}
