import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/**
 * PageHeader — canonical SiGMA page-title block.
 *
 * One source of truth for the icon-chip + title + sub-text rhythm used at the
 * top of every page (see Backups, Agents, Activity, Voice, Skills, Usage,
 * Contacts, Webhooks, Messaging, Automations, Alerts). Use this everywhere
 * instead of hand-rolling the JSX so the chip size, type scale, gap, and
 * colour tokens stay locked across the app.
 *
 * Layout:
 *   ┌────────┐  Title (text-2xl font-semibold leading-tight)
 *   │ ICON   │  Description (text-sm text-muted-foreground mt-1)
 *   │ (chip) │
 *   └────────┘
 *
 *   icon chip:  w-10 h-10 rounded-2xl bg-sidebar-accent
 *   icon glyph: w-5 h-5 text-brand-icon strokeWidth=2
 *   gap:        gap-3 between chip and text column
 *   slot:       `actions` renders right-aligned controls (refresh button, etc.)
 */
export interface PageHeaderProps {
  icon: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  /** Right-aligned action area (buttons, badges). */
  actions?: ReactNode;
  /** Extra className applied to the outer flex container. */
  className?: string;
}

export function PageHeader({ icon: Icon, title, description, actions, className }: PageHeaderProps) {
  return (
    <div className={`flex items-start gap-3 ${className ?? ""}`}>
      <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
        <Icon className="w-5 h-5 text-brand-icon" strokeWidth={2} />
      </div>
      <div className="min-w-0 flex-1">
        <h1 className="text-2xl font-semibold leading-tight">{title}</h1>
        {description ? (
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="shrink-0 md:mt-1.5 flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export default PageHeader;
