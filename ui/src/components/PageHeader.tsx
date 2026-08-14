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
 *   icon chip:  w-10 h-10 rounded-lg bg-sidebar-accent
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
    /* flex-wrap + a basis on the title column: when the actions no longer fit
       beside it they WRAP to their own row, instead of `shrink-0` squeezing the
       title into a tall narrow column. Keyed off the container, not a viewport
       breakpoint, because a page is also narrow when the assist panel is open
       on a wide screen. */
    <div className={`flex flex-col md:flex-row md:flex-wrap md:items-start gap-3 ${className ?? ""}`}>
      <div className="flex items-start gap-3 min-w-0 flex-1 md:basis-96">
        <div className="w-10 h-10 rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
          <Icon className="w-5 h-5 text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold leading-tight break-words">{title}</h1>
          {description ? (
            <p className="text-sm text-muted-foreground mt-1 max-w-2xl">{description}</p>
          ) : null}
        </div>
      </div>
      {actions ? (
        /* Wraps below the title once they collide, so the title keeps a
           readable measure and the actions row can flex-wrap freely. */
        <div className="md:ml-auto md:mt-1.5 flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}

export default PageHeader;
