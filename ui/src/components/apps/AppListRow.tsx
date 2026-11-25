import { useId } from "react";
import { Link } from "react-router-dom";
import { AppWindow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { arcAppPageHref } from "@/lib/app-routes";
import { AppPanelViewChoice } from "./AppPanelViewChoice";
import type { AppListRow as Row } from "./apps-list-api";

/** How many of an app's problems a row lists before it says how many more there are. */
const PROBLEMS_SHOWN = 3;

const PROJECT_APP_NOTE = "Needs your approval before it can open. Approving apps is not available yet.";
const NOT_A_PAGE_NOTE = "This app is not made to open as a page.";

/**
 * One app on the Apps page: its title and one line on what it is, where it comes from, and what the person can do
 * with it. Arc's own apps that open as a page have Open and a switch that puts them on the menu. A project's app has
 * neither yet (it opens once approved, a later release), so it says that rather than offer a dead link. An app that
 * does not read says what is wrong in its manifest's words and who can fix it.
 */
export function AppListRow({
  row,
  sourceLabel,
  onMenu,
  menuLocked,
  onMenuChange,
}: {
  row: Row;
  /** "Arc's own", or the project's name. */
  sourceLabel: string;
  onMenu: boolean;
  /** The switch is held while the menu is being read or this app's change is on its way. */
  menuLocked: boolean;
  onMenuChange: (on: boolean) => void;
}) {
  const titleId = useId();
  const title = row.title || "The apps folder";
  const href = row.ok && row.ref.source === "arc" && row.places.includes("page") ? arcAppPageHref(row.ref.name) : null;

  return (
    <li data-app={row.key} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-6">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span aria-hidden className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent">
          <AppWindow className="h-5 w-5 text-brand-icon" strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <p id={titleId} className="truncate text-sm font-medium text-foreground">
            {title}
          </p>
          {row.ok ? (
            row.description ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{row.description}</p> : null
          ) : (
            <ProblemLines problems={row.problems} />
          )}
          <p className="mt-1 text-xs text-muted-foreground">{sourceLabel}</p>
        </div>
      </div>
      {row.ok ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:w-64 sm:shrink-0 sm:justify-end">
          {row.ref.source === "project" ? (
            <p className="text-xs text-muted-foreground sm:text-right">{PROJECT_APP_NOTE}</p>
          ) : href ? (
            <>
              <Button asChild variant="outline" size="sm" className="h-11 px-3 text-xs sm:h-8">
                <Link to={href} aria-label={`Open ${title}`}>
                  Open
                </Link>
              </Button>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Switch checked={onMenu} disabled={menuLocked} onCheckedChange={onMenuChange} aria-describedby={titleId} />
                On the menu
              </label>
              {row.ref.name === "arc-live" && row.places.includes("panel") ? <AppPanelViewChoice appName={row.ref.name} /> : null}
            </>
          ) : (
            <p className="text-xs text-muted-foreground sm:text-right">{NOT_A_PAGE_NOTE}</p>
          )}
        </div>
      ) : null}
    </li>
  );
}

/** What the runtime found wrong, first lines only, under a sentence on what it means for the person. */
function ProblemLines({ problems }: { problems: string[] }) {
  const shown = problems.slice(0, PROBLEMS_SHOWN);
  const more = problems.length - shown.length;
  return (
    <div data-app-problems className="mt-0.5 space-y-0.5 text-xs">
      <p className="text-destructive">This app cannot open because it has a problem. Ask your agent to fix it.</p>
      {shown.map((problem) => (
        <p key={problem} className="break-words text-muted-foreground">
          {problem}
        </p>
      ))}
      {more > 0 ? <p className="text-muted-foreground">and {more} more</p> : null}
    </div>
  );
}
