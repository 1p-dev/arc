/**
 * Row: children left to right, wrapping onto new lines when the container is
 * too narrow (buttons may wrap onto their own row on a phone). `justify` and
 * `align` are the standard A2UI names mapped to flexbox.
 */
import { ALIGN_CSS, JUSTIFY_CSS, alignOf, justifyOf, type Align, type Justify } from "./layout";
import { weightStyle, type ComponentProps } from "./types";

export interface RowProps {
  justify?: Justify;
  align?: Align;
}

export default function Row({ children, justify, align, accessibility, weight, density }: ComponentProps<RowProps>) {
  const j = justifyOf(justify);
  const a = alignOf(align);
  return (
    <div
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
