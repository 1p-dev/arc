import { sanitizeUiModelLabel } from "@/lib/chatModelNotices";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * The "via …" tag for a router row served through another service than its
 * maker's own (Antigravity serving Claude, for example). Two rows of the same
 * model on different services must never look the same in a picker, so both
 * pickers show it from here.
 */
export function modelUpstreamTag(model: Pick<ModelChoice, "upstream">): { label: string; title: string } | undefined {
  const raw = model.upstream?.label;
  if (!raw) return undefined;
  const label = sanitizeUiModelLabel(raw);
  if (!label) return undefined;
  return {
    label: `via ${label}`,
    title: `Served through ${label} on this router, not the maker's own service`,
  };
}

/**
 * The mark on a router row that two of the router's services serve (one id,
 * listed once): it shows in each service's group, and the router, not the
 * pick, decides which account runs it (router plan v2, question 3). The
 * label says what it picks on its own, so its meaning never rests on the
 * tooltip (a screen reader and a touch screen have none).
 */
export const ROUTER_PICKS_MARK = {
  label: "Router picks the account",
  title: "The router picks which account runs it",
} as const;
