/**
 * Compact one-line summary for connected sources set to be searched only when
 * named. Keeps the footer small on every turn (ranked, hydrated, raw, and
 * hits-only) while directing each surface to its verified on-demand discovery
 * tool so callers can still find and search named-only sources after
 * compaction.
 */

export type NamedOnlySourceKind = "memory_spaces" | "sources" | "workspaces";

export type NamedOnlySummarySurface = "agent" | "operator";

export type NamedOnlySummaryInput = {
  count: number;
  surface: NamedOnlySummarySurface;
  /** Connection kinds represented among the omitted named-only sources (agent surface). */
  kinds?: readonly NamedOnlySourceKind[];
};

const KIND_ORDER: readonly NamedOnlySourceKind[] = ["memory_spaces", "sources", "workspaces"];

function normalizeKinds(kinds: readonly NamedOnlySourceKind[] | undefined): NamedOnlySourceKind[] {
  if (!kinds || kinds.length === 0) {
    return ["memory_spaces"];
  }
  const present = new Set(kinds);
  const ordered = KIND_ORDER.filter((kind) => present.has(kind));
  return ordered.length > 0 ? ordered : ["memory_spaces"];
}

function agentNoun(count: number, kinds: readonly NamedOnlySourceKind[]): string {
  const plural = count !== 1;
  if (kinds.length === 1) {
    if (kinds[0] === "memory_spaces") {
      return plural ? "named-only memory spaces" : "named-only memory space";
    }
    if (kinds[0] === "sources") {
      return plural ? "named-only Fold sources" : "named-only Fold source";
    }
    return plural ? "named-only workspaces" : "named-only workspace";
  }
  return plural ? "named-only sources" : "named-only source";
}

/**
 * One-line count and per-surface discovery hint for named-only sources left
 * out of an automatic search; null when none were left out.
 */
export function formatNamedOnlySummary(input: NamedOnlySummaryInput): string | null {
  if (!Number.isInteger(input.count) || input.count <= 0) {
    return null;
  }
  if (input.surface === "operator") {
    const noun = input.count === 1 ? "named-only memory space" : "named-only memory spaces";
    return `${input.count} ${noun} (call memory_spaces for refs, then pass in \`sources\`)`;
  }
  const kinds = normalizeKinds(input.kinds);
  const kindArg = kinds.map((kind) => JSON.stringify(kind)).join(" | ");
  const noun = agentNoun(input.count, kinds);
  return `${input.count} ${noun} (list refs with context_connections({ action: "inspect", kind: ${kindArg}, membership: "linked" }) and pass in \`sources\`)`;
}
