/**
 * Path-backed tab state for a page whose tabs are a `:tab` route segment.
 *
 * A tab is a place: it should have a URL you can link, reload and reach with
 * Back. Pages that held their tab in useState had none of that, and pages that
 * held it in a query string with `replace: true` had a URL but still no
 * history.
 *
 * The default tab lives at the bare path rather than at `/base/<default>`, so
 * the landing URL stays clean and there is exactly one URL per tab.
 */
import { useCallback } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

export interface TabRoute<T extends string> {
  /** The active tab, falling back to `defaultTab` for an unknown segment. */
  tab: T;
  /** Navigate to a tab. Pushes, so Back returns to the previous tab. */
  setTab: (next: T) => void;
  /** The path a tab lives at, for links and tests. */
  routeFor: (tab: T) => string;
  /**
   * Segments after the tab's own, for a place inside a tab
   * (`/admin/backups/restore/chosen` is `["chosen"]` under `restore`).
   * Empty at the tab itself and on the default tab's bare path.
   */
  subpath: string[];
}

export function tabRoutePath<T extends string>(
  basePath: string,
  defaultTab: T,
  tab: T,
  slugs?: Partial<Record<T, string>>,
): string {
  if (tab === defaultTab) return basePath;
  return `${basePath}/${slugs?.[tab] ?? tab}`;
}

export function useTabRoute<T extends string>({
  basePath,
  tabs,
  defaultTab,
  slugs,
}: {
  basePath: string;
  tabs: readonly T[];
  defaultTab: T;
  /** Override the URL segment for a tab, e.g. camelCase -> kebab-case. */
  slugs?: Partial<Record<T, string>>;
}): TabRoute<T> {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();

  // Read the segment off the pathname rather than a :tab param. Some of these
  // routes must be declared as explicit statics (a sibling :id route would
  // otherwise swallow them, and react-router v6 has no regex params), and
  // those carry no param at all.
  const segments = pathname.startsWith(`${basePath}/`)
    ? pathname.slice(basePath.length + 1).split("/").filter(Boolean)
    : [];
  const segment = segments[0];
  const bySlug = new Map<string, T>(tabs.map((tab) => [slugs?.[tab] ?? tab, tab]));
  const matched = segment ? bySlug.get(segment) : undefined;
  const tab = matched ?? defaultTab;
  const subpath = matched ? segments.slice(1) : [];

  const routeFor = useCallback(
    (next: T) => tabRoutePath(basePath, defaultTab, next, slugs),
    // slugs is a literal at every call site; basePath and defaultTab are
    // constants. Listing them keeps the rule honest without churn.
    [basePath, defaultTab, slugs],
  );

  const setTab = useCallback(
    (next: T) => {
      // Any query the page carries (scope, search) belongs to the page, not to
      // the tab, so it survives the move.
      const query = searchParams.toString();
      navigate(`${tabRoutePath(basePath, defaultTab, next, slugs)}${query ? `?${query}` : ""}`);
    },
    [basePath, defaultTab, navigate, searchParams, slugs],
  );

  return { tab, setTab, routeFor, subpath };
}
