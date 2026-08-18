import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/**
 * EmptyState — canonical SiGMA illustrated empty state.
 *
 * Use anywhere a list / table / panel renders zero items. One source of
 * truth for the icon-chip + headline + sub-text rhythm so the page-to-page
 * rhythm stays locked.
 *
 *   md (default)              lg (page-level, e.g. "no results for X")
 *   ┌────────┐                ┌────────────┐
 *   │ ICON   │  12x12 chip    │            │  20x20 chip, rounded-2xl
 *   └────────┘                │   ICON     │
 *   Headline                  │            │
 *   Sub-text                  └────────────┘
 *                             Headline (larger)
 *                             Sub-text (larger)
 *                             [ action buttons ]
 */
export interface EmptyStateProps {
  icon: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  /** Buttons or links to resolve the empty state (e.g. widen a filter). Only meaningful with size="lg". */
  action?: ReactNode;
  /** "lg" is the hero treatment for a page's primary content being empty, e.g. zero search results. */
  size?: "md" | "lg";
  /** Extra className applied to the outer flex container (e.g. padding). */
  className?: string;
}

export function EmptyState({ icon: Icon, title, description, action, size = "md", className }: EmptyStateProps) {
  if (size === "lg") {
    return (
      <div className={`flex flex-col items-center justify-center text-center py-16 px-6 ${className ?? ""}`}>
        <div className="w-20 h-20 rounded-2xl bg-muted/40 flex items-center justify-center mb-4">
          <Icon className="w-10 h-10 text-muted-foreground/60" strokeWidth={1.5} />
        </div>
        <p className="text-base font-semibold text-foreground">{title}</p>
        {description ? (
          <p className="text-sm text-muted-foreground mt-1.5 max-w-sm leading-relaxed">{description}</p>
        ) : null}
        {action ? <div className="flex flex-wrap justify-center gap-2 mt-5">{action}</div> : null}
      </div>
    );
  }

  return (
    <div className={`flex flex-col items-center justify-center text-center py-12 px-6 ${className ?? ""}`}>
      <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mb-3">
        <Icon className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description ? (
        <p className="text-xs text-muted-foreground mt-1 max-w-sm">{description}</p>
      ) : null}
      {action ? <div className="flex flex-wrap justify-center gap-2 mt-4">{action}</div> : null}
    </div>
  );
}

export default EmptyState;
