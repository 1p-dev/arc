import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/**
 * EmptyState — canonical SiGMA illustrated empty state.
 *
 * Use anywhere a list / table / panel renders zero items. One source of
 * truth for the icon-chip + headline + sub-text rhythm so the page-to-page
 * rhythm stays locked.
 *
 *   ┌────────┐
 *   │ ICON   │   12x12 chip in rounded-2xl bg-sidebar-accent
 *   └────────┘
 *   Headline    text-sm font-medium text-foreground
 *   Sub-text    text-xs text-muted-foreground (max-w-sm)
 */
export interface EmptyStateProps {
  icon: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  /** Extra className applied to the outer flex container (e.g. padding). */
  className?: string;
}

export function EmptyState({ icon: Icon, title, description, className }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center justify-center text-center py-12 px-6 ${className ?? ""}`}>
      <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
        <Icon className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description ? (
        <p className="text-xs text-muted-foreground mt-1 max-w-sm">{description}</p>
      ) : null}
    </div>
  );
}

export default EmptyState;
