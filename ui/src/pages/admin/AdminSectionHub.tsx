import { useId, useMemo } from "react";
import { Link } from "react-router-dom";
import { EmptyState } from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { Button } from "@/components/ui/button";
import { EMPTY_STATE_BUTTON_SIZE } from "@/components/ProjectScopedEmptyState";
import { adminSectionByRoute, sectionPages } from "@/components/nav/admin-sections";
import { ADMIN_NAV, type NavNode } from "@/components/nav/nav-tree";
import { useAdminNavTree } from "@/components/nav/use-admin-nav-tree";
import { defineAssist, type SiteAssistDefinition } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { AdminMenuSearch } from "./hub/AdminMenuSearch";
import { HUB_LABEL } from "./hub/hub-classes";
import { HubPageList } from "./hub/HubPageList";
import { HubTile } from "./hub/HubTile";

/** The Runtime page, where the Advanced and Development switches that reveal gated pages live. */
const RUNTIME_PAGE = "/admin/gateway";

/** What the page assistant is told on a section's hub page, from the section's own entry in the Admin tree. */
function hubAssist(section: NavNode, common: readonly NavNode[], rest: readonly NavNode[]): SiteAssistDefinition {
  const tiles = common.map((page) => page.label).join(", ");
  const others = rest.map((page) => page.label).join(", ");
  return defineAssist({
    id: `admin-hub-${section.key.replace(/^admin-/, "")}`,
    title: section.label,
    coverage: {
      level: "info",
      notes: "A section's directory page. The pages it links to carry their own coverage.",
    },
    summary:
      `Admin > ${section.label}: the ${section.label} section's own page, which its icon on the Admin rail and its ` +
      `heading in the Admin menu open. ${section.summary ?? ""} ` +
      `At the top a search field ("Search Admin…", Ctrl K) finds any Admin page in any section by its name, section ` +
      `or what it is for, the results replacing the page while a query is typed. ` +
      (tiles
        ? `Its most-used pages are big tiles at the top (${tiles}), some with a live state such as requests waiting` +
          (others ? `; under them, headed "More in ${section.label}", the rest of its pages (${others}), each with a line on what it is for.` : ".")
        : `Its pages are listed under "Pages", each with a line on what it is for.`),
    skills: ["ui-admin"],
    panel: {
      autoOpen: true,
      intro: "Player One can help you with admin, just ask here.",
      placeholder: `Ask about ${section.label}...`,
      title: section.label,
    },
  });
}

/**
 * A section's hub page (operator, 2026-11-15, option A): /admin/communications
 * and its siblings, one for each group of the Admin tree, opened by the
 * section's rail icon and its heading in the full menu. The section's icon,
 * name and summary; the Admin search over every section
 * (`hub/AdminMenuSearch.tsx`); its most-used pages as big tiles, a live hint on those
 * that have one (`hub/tile-hints.tsx`); then the section's other pages with
 * their lines under "More in <section>", as the Overview lists them. All of it is read from the Admin tree, so the hub, the menu and the
 * Overview cannot drift apart.
 *
 * A section whose pages are all gated off in this browser (Developer, until
 * Advanced is on) says so, with the way to the switch.
 */
export default function AdminSectionHub({ route }: { route: string }) {
  const tree = useAdminNavTree();
  // The section as the tree declares it, for its name, icon and summary, and
  // as this browser sees it, for its pages.
  const declared = adminSectionByRoute(ADMIN_NAV, route);
  const visible = adminSectionByRoute(tree, route);
  const section = visible ?? declared;
  const { common, rest } = useMemo(() => (visible ? sectionPages(visible) : { common: [], rest: [] }), [visible]);
  const assist = useMemo(() => (section ? hubAssist(section, common, rest) : null), [section, common, rest]);
  useAssistDefinition(assist, "page");
  const tilesId = useId();
  const pagesId = useId();
  if (!section) return null;

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={section.icon}
          eyebrow={(
            // A phone's press reaches 44px through the link's own pseudo-element; the line keeps its height.
            <Link
              to="/admin"
              data-admin-hub-eyebrow
              className="relative rounded-sm transition-colors duration-150 after:absolute after:-inset-x-2 after:-inset-y-4 after:content-[''] hover:text-foreground sm:after:hidden"
            >
              Admin
            </Link>
          )}
          title={section.label}
          description={section.summary}
        />
      )}
    >
      <div
        className="flex max-w-[58rem] flex-col gap-9"
        data-admin-hub={section.key}
        data-assist-surface={`Admin › ${section.label}`}
      >
        <AdminMenuSearch>
          {common.length + rest.length === 0 ? (
            <EmptyState
              icon={section.icon}
              size="lg"
              title={`No ${section.label} pages here yet`}
              description={`The ${section.label} pages appear in this browser once Advanced is switched on, on the Runtime page.`}
              action={(
                <Button asChild size={EMPTY_STATE_BUTTON_SIZE} variant="outline">
                  <Link to={RUNTIME_PAGE}>Open Runtime</Link>
                </Button>
              )}
            />
          ) : null}
          {common.length > 0 ? (
            <section aria-labelledby={tilesId} className="flex flex-col gap-3">
              <h2 id={tilesId} className={HUB_LABEL}>Most used</h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(min(15rem,100%),1fr))] sm:gap-4">
                {common.map((page) => <HubTile key={page.key} page={page} size="hub" />)}
              </div>
            </section>
          ) : null}
          {/* Only the pages that are not tiles, as the Overview lists them (Frank,
              2026-11-15: not "all pages"); a section whose pages are all tiles
              has no list, and one with no tiles (Developer) lists every page. */}
          {rest.length > 0 ? (
            <section aria-labelledby={pagesId} className="flex flex-col gap-3">
              <div className="flex items-baseline gap-2">
                <h2 id={pagesId} className={HUB_LABEL}>{common.length > 0 ? `More in ${section.label}` : "Pages"}</h2>
                <span className="text-xs tabular-nums text-muted-foreground">{rest.length}</span>
              </div>
              <HubPageList pages={rest} labelledBy={pagesId} />
            </section>
          ) : null}
        </AdminMenuSearch>
      </div>
    </PageShell>
  );
}
