/**
 * Column: children top to bottom. `justify` runs along the column and `align`
 * across it, the standard A2UI names mapped to flexbox.
 */
import { ALIGN_CSS, JUSTIFY_CSS, alignOf, justifyOf, type Align, type Justify } from "./layout";
import { weightStyle, type ComponentProps } from "./types";

export interface ColumnProps {
  justify?: Justify;
  align?: Align;
}

export default function Column({ children, justify, align, accessibility, weight, density }: ComponentProps<ColumnProps>) {
  const j = justifyOf(justify);
  const a = alignOf(align);
  return (
    <div
      className="uc-column" data-view="Column"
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
