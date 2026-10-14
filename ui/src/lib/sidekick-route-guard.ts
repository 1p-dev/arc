import { SIDEKICK_ROUTE, isSidekickPath, isSidekickViewPath, sidekickPathForChatPath } from "@/lib/chat-routes";
import { withPresentationSearch } from "@/lib/presentation";

/**
 * Where a sidebar window at `pathname` should be instead, or null when it is
 * already on its own page. Pure, for the tests.
 */
export function sidekickRedirectTarget(sidebar: boolean, pathname: string, openedWithSearch: string): string | null {
  if (!sidebar || isSidekickPath(pathname) || isSidekickViewPath(pathname)) return null;
  const path = sidekickPathForChatPath(pathname) ?? SIDEKICK_ROUTE;
  return withPresentationSearch(path, openedWithSearch);
}
