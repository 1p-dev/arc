import type { ReactNode } from "react";

/**
 * A block within a section of the Resources page. Its heading sits flush with
 * the section header's icon tile, so every heading on the page shares one left
 * edge and only the type size marks the level. Padding belongs to the cards
 * inside, never to this wrapper.
 */
export function SubSection({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {actions}
      </div>
      {description ? (
        <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      ) : null}
      <div className="mt-3">{children}</div>
    </div>
  );
}
