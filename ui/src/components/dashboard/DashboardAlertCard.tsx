import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

export type DashboardAlertTone = "danger" | "warning" | "neutral";

const EDGE: Record<DashboardAlertTone, string> = {
  danger: "border-l-4 border-l-destructive",
  warning: "border-l-4 border-l-warning",
  neutral: "",
};

const ICON: Record<DashboardAlertTone, string> = {
  danger: "text-destructive",
  warning: "text-[hsl(var(--tone-warning-fg))]",
  neutral: "text-muted-foreground",
};

/**
 * A dashboard warning drawn as one more card in the status row, after the
 * status cards, so the row wraps onto a second line when warnings are present
 * instead of stacking banners under it. Same surface and height as the status
 * cards; the severity shows as a left edge (ui-design) and in the icon. It
 * spans two columns where the row has them, since a warning carries a sentence.
 *
 * With `href` the title is a stretched link covering the card; `actions` sit
 * above that link so they stay their own controls.
 */
export function DashboardAlertCard({
  tone,
  icon: Icon,
  label,
  title,
  description,
  detail,
  href,
  actions,
  role = "alert",
  ariaLabel,
}: {
  tone: DashboardAlertTone;
  icon: LucideIcon;
  /** The area it concerns, in the status cards' small header style. */
  label: string;
  title: string;
  description: ReactNode;
  detail?: ReactNode;
  href?: string;
  actions?: ReactNode;
  role?: "alert" | "status";
  ariaLabel: string;
}) {
  return (
    <section
      role={role}
      aria-label={ariaLabel}
      className={cn(
        "group relative flex min-h-36 w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card p-4 text-left shadow-sm transition-[border-color,box-shadow] duration-200 [@container_dashboard-overview_(min-width:34rem)]:col-span-2",
        EDGE[tone],
        href && "hover:shadow-md focus-within:ring-2 focus-within:ring-ring",
      )}
    >
      <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
        <Icon aria-hidden className={cn("h-4 w-4 shrink-0", ICON[tone])} />
        <span className="min-w-0 flex-1 leading-tight">{label}</span>
        {href ? (
          <ChevronRight aria-hidden className="h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none" />
        ) : null}
      </div>
      <h2 className="mt-2 line-clamp-2 text-sm font-semibold text-foreground">
        {href ? (
          <Link to={href} className="after:absolute after:inset-0 focus-visible:outline-none">
            {title}
          </Link>
        ) : (
          title
        )}
      </h2>
      <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{description}</p>
      {detail ? <p className="mt-1 line-clamp-2 text-xs text-foreground/80">{detail}</p> : null}
      {actions ? <div className="relative z-10 mt-auto flex flex-wrap items-center gap-2 pt-3">{actions}</div> : null}
    </section>
  );
}

export default DashboardAlertCard;
