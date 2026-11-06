import { createContext, useContext } from "react";
import type { PanelOpenInput } from "./usePanels";

/**
 * The page's tabs, for anything on the page that opens one (private-repo/1p/plans/panels/
 * ruling 35): a workspace listing's file click, a search hit. Provided by
 * `PageWithTabs`; null outside one, where the opener does what it did before.
 * Its own module so the explorer can read it without importing the host,
 * which itself draws an explorer in the Files tab.
 */
export type PageTabs = {
  open: (input: PanelOpenInput) => void;
};

export const PageTabsContext = createContext<PageTabs | null>(null);

export function usePageTabs(): PageTabs | null {
  return useContext(PageTabsContext);
}

/** A tab's title from a file path: the file's name, short (private-repo/1p/plans/panels/ ruling 6). */
export function fileTabTitle(path: string): string {
  const name = path.split("/").pop() || path;
  return name.length > 24 ? `${name.slice(0, 23)}…` : name;
}
