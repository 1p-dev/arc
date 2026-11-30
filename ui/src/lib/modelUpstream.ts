import type { ModelChoice } from "@/monitors/hooks";

/**
 * The "via …" tag for a router row served through another service than its
 * maker's own (Antigravity serving Claude, for example). Two rows of the same
 * model on different services must never look the same in a picker, so both
 * pickers show it from here.
 */
export function modelUpstreamTag(model: Pick<ModelChoice, "upstream">): { label: string; title: string } | undefined {
  const label = model.upstream?.label?.trim();
  if (!label) return undefined;
  return {
    label: `via ${label}`,
    title: `Served through ${label} on this router, not the maker's own service`,
  };
}
