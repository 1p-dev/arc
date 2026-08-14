/**
 * Routes for the job list's views.
 *
 * Their own module, not the page: the paths are referenced from the page, from
 * the platform skills, and from links agents write into chat, so they get one
 * home the way project and agent routes do.
 */
export type JobListView =
  | "active" | "all" | "working" | "needs_input"
  | "paused" | "completed" | "failed" | "cancelled" | "archived";

/**
 * URL slug per view. Lowercase and hyphenated, web convention, the same shape
 * the job detail tabs use.
 *
 * The views live under /jobs/view/<slug> rather than /jobs/<slug> so a job
 * whose id happens to read like a view name can never be shadowed by a static
 * route -- the detail page owns every other segment under /jobs.
 */
export const VIEW_SLUG: Record<JobListView, string> = {
  all: "all",
  active: "active",
  // No Working tab is rendered, but the view exists server-side for counts,
  // so it keeps a slug rather than being unroutable.
  working: "working",
  needs_input: "needs-input",
  paused: "paused",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  archived: "archived",
};
export const VIEW_BY_SLUG = new Map<string, JobListView>(
  (Object.entries(VIEW_SLUG) as Array<[JobListView, string]>).map(([key, slug]) => [slug, key]),
);

/** The route for a view. "all" is the bare list, so /jobs stays the landing page. */
export function jobsViewRoute(view: JobListView): string {
  return view === "all" ? "/jobs" : `/jobs/view/${VIEW_SLUG[view]}`;
}
