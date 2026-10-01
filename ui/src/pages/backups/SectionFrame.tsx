import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { BACKUPS_BASE_PATH, EVERYTHING_LABEL } from "./sections";

/**
 * A "..." section's frame: the way back to the tabs, then the section.
 * The page header above already names the section; this keeps the finer
 * controls one step from the one-click Backup and Restore.
 */
export function SectionFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-6" data-assist-surface={`Backups › ${label}`}>
      <nav aria-label="Breadcrumb">
        <Link
          to={BACKUPS_BASE_PATH}
          className="inline-flex min-h-8 items-center gap-1 rounded-md text-xs text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          {EVERYTHING_LABEL}
        </Link>
      </nav>
      <section aria-label={label}>{children}</section>
    </div>
  );
}
