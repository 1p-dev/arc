import { useId } from "react";
import { Link } from "react-router-dom";
import { overviewSectionPages } from "@/components/nav/admin-sections";
import type { NavNode } from "@/components/nav/nav-tree";
import { HUB_WELL, WELL_ROW } from "../hub/hub-classes";
import { HubTile } from "../hub/HubTile";

/**
 * One section on the Admin Overview (operator, 2026-11-15, option C): a panel
 * on the recessed track with the section's icon, its name (a link to its hub
 * page) and its summary; its most-used pages as tiles, then the rest as a
 * short list headed "More in <section>". A section with no most-used pages
 * (Developer) lists them all, under no heading of its own.
 */
export function SectionPanel({ section }: { section: NavNode }) {
  const headingId = useId();
  const moreId = useId();
  const { common, rest } = overviewSectionPages(section);
  return (
    <section
      aria-labelledby={headingId}
      data-admin-overview-section={section.key}
      className={`${HUB_WELL} flex flex-col gap-4 rounded-2xl p-3.5 sm:p-[18px]`}
    >
      <div className="relative flex items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] bg-card text-sidebar-foreground">
          <section.icon className="h-[18px] w-[18px]" strokeWidth={2} aria-hidden="true" />
        </span>
        <div className="flex min-w-0 flex-col gap-px">
          <h2 id={headingId} className="text-base font-semibold leading-snug">
            {/* The whole head is the press target (at least 44px), the title its words. */}
            <Link
              to={section.to ?? "/admin"}
              className="rounded-sm underline-offset-4 after:absolute after:-inset-1 after:rounded-[12px] after:content-[''] hover:underline"
            >
              {section.label}
            </Link>
          </h2>
          {section.summary ? <p className="text-[13px] leading-snug text-muted-foreground">{section.summary}</p> : null}
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-5">
        {common.length > 0 ? (
          <div className="grid min-w-0 flex-[3_1_30rem] grid-cols-1 gap-2.5 sm:grid-cols-[repeat(auto-fit,minmax(min(9.5rem,100%),1fr))] sm:gap-3">
            {common.map((page) => <HubTile key={page.key} page={page} size="overview" />)}
          </div>
        ) : null}
        {rest.length > 0 ? (
          <div className="flex min-w-0 flex-[2_1_16rem] flex-col gap-1.5">
            {common.length > 0 ? <h3 id={moreId} className="px-2.5 text-xs font-semibold leading-snug text-muted-foreground">More in {section.label}</h3> : null}
            <ul role="list" aria-labelledby={common.length > 0 ? moreId : headingId} className="flex flex-col gap-0.5">
              {rest.map((page) => (
                <li key={page.key}>
                  <Link
                    to={page.to ?? "/admin"}
                    title={page.description}
                    data-admin-overview-row={page.key}
                    className={`${WELL_ROW} min-h-11 gap-2.5 px-2.5 text-sm sm:min-h-[38px]`}
                  >
                    <page.icon className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{page.label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
