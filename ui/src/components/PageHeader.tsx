import type { LucideIcon } from "lucide-react";
import { AdminParentLink } from "@/components/shell/AdminParentLink";
import type { ReactNode } from "react";
import { useInRouterContext, useLocation } from "react-router-dom";
import { PageFilterInput } from "@/components/shell/PageFilterInput";
import { pageFilterFor } from "@/components/shell/header-search-pages";

/**
 * PageHeader — canonical SiGMA page-title block.
 *
 * One source of truth for the icon-chip + title + sub-text rhythm used at the
 * top of every page (see Backups, Agents, Activity, Voice, Skills, Usage,
 * Contacts, Webhooks, Messaging, Active, Alerts). Use this everywhere
 * instead of hand-rolling the JSX so the chip size, type scale, gap, and
 * colour tokens stay locked across the app.
 *
 * Layout:
 *   ┌────────┐  Title (text-2xl font-semibold leading-tight)
 *   │ ICON   │  Description (text-sm text-muted-foreground mt-1)
 *   │ (chip) │
 *   └────────┘
 *
 *   icon chip:  w-[50px] h-[50px] rounded-lg bg-sidebar-accent
 *   icon glyph: w-[25px] h-[25px] text-brand-icon strokeWidth=2
 *
 * The chip sits off the Tailwind spacing scale on purpose: 40px read small
 * beside the 2xl title, and 48px was the nearest step below the size that
 * actually balanced it. Change it HERE and every page follows.
 *   gap:        gap-3 between chip and text column
 *   slot:       `actions` renders right-aligned controls (refresh button, etc.)
 *
 * On a live-filter route (header-search-pages.ts) the header row also carries
 * the shared filter input, first in the actions area (private-repo/1p/plans/ui-shell/, B6):
 * the page writes nothing for it, and a page with a box of its own is marked
 * in the table instead.
 */
export interface PageHeaderProps {
  icon: LucideIcon;
  title: ReactNode;
  /**
   * A short line over the title naming where the page sits, such as "Admin"
   * over an Admin section's hub page, often a link back there.
   */
  eyebrow?: ReactNode;
  description?: ReactNode;
  /** Right-aligned action area (buttons, badges). */
  actions?: ReactNode;
  /**
   * Sits directly beside the title. For something that belongs TO the title --
   * the explain button, a status chip -- rather than a page control, which
   * belongs in `actions` where the eye already looks for controls.
   */
  titleAction?: ReactNode;
  /**
   * A row beneath the description, spanning the header. For helpers that
   * belong to the whole page rather than to its title -- a walkthrough, a
   * hint, a "do this for me" button -- which would crowd the title in
   * `titleAction` and read as page controls in `actions`.
   */
  underDescription?: ReactNode;
  /** Extra className applied to the outer flex container. */
  className?: string;
  /**
   * Off for a detail page that has its own back control to its page (a Vault item), so a phone does not show the
   * Admin section's back link over it as well.
   */
  sectionBackLink?: boolean;
}

export function PageHeader({
  icon: Icon,
  title,
  eyebrow,
  description,
  actions,
  titleAction,
  underDescription,
  className,
  sectionBackLink = true,
}: PageHeaderProps) {
  return (
    /* flex-wrap + a basis on the title column: when the actions no longer fit
       beside it they WRAP to their own row, instead of `shrink-0` squeezing the
       title into a tall narrow column. Keyed off the container, not a viewport
       breakpoint, because a page is also narrow when the assist panel is open
       on a wide screen. */
    <div className={`flex flex-col md:flex-row md:flex-wrap md:items-start gap-3 ${className ?? ""}`}>
      <div className="flex items-start gap-3 min-w-0 flex-1 md:basis-96">
        <div className="w-[50px] h-[50px] rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
          <Icon className="w-[25px] h-[25px] text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          {/* A page's own line over its title; else, on a phone, an Admin page's back control to its section's hub. */}
          {eyebrow ? <p className="mb-0.5 text-xs font-medium text-muted-foreground">{eyebrow}</p> : sectionBackLink ? <AdminParentLink /> : null}
          {titleAction ? (
            /* Wraps rather than shrinking the heading: a long title on a narrow
               page pushes the adornment to the next line instead of chopping
               the words it belongs to. */
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <h1 className="text-2xl font-semibold leading-tight break-words min-w-0">{title}</h1>
              {titleAction}
            </div>
          ) : (
            <h1 className="text-2xl font-semibold leading-tight break-words">{title}</h1>
          )}
          {description ? (
            <p className="text-sm text-muted-foreground mt-1 max-w-2xl">{description}</p>
          ) : null}
          {underDescription ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">{underDescription}</div>
          ) : null}
        </div>
      </div>
      <HeaderActions actions={actions} />
    </div>
  );
}

/** The router is optional: a PageHeader drawn outside one has no route to filter. */
function HeaderActions({ actions }: { actions?: ReactNode }) {
  return useInRouterContext()
    ? <RoutedHeaderActions actions={actions} />
    : <HeaderActionsRow>{actions}</HeaderActionsRow>;
}

function RoutedHeaderActions({ actions }: { actions?: ReactNode }) {
  const filter = pageFilterFor(useLocation().pathname);
  return (
    <HeaderActionsRow>
      {filter ? (
        // Beside the buttons on a phone until the row is too narrow, then on
        // a line of its own; a fixed width from md, where the row sits beside
        // the title.
        <PageFilterInput placeholder={filter.placeholder} className="basis-48 flex-1 md:w-64 md:flex-none" />
      ) : null}
      {actions}
    </HeaderActionsRow>
  );
}

function HeaderActionsRow({ children }: { children?: ReactNode }) {
  if (!children || (Array.isArray(children) && children.every((child) => !child))) return null;
  /* Wraps below the title once they collide, so the title keeps a readable
     measure and the actions row can flex-wrap freely. */
  return <div className="md:ml-auto md:mt-1.5 flex flex-wrap items-center gap-2">{children}</div>;
}

export default PageHeader;
