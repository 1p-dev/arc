import { shareCountBadge } from "@/components/sharing/share-counts";
import type { AppRailPage } from "./app-rail-types";

/** A page's name with its number, as a screen reader says it. Undefined without one: the row's own text is enough. */
export function pageLabel({ name, count }: AppRailPage): string | undefined {
  return count && shareCountBadge(count.value) ? `${name}, ${count.words}` : undefined;
}
