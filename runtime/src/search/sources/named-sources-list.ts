/**
 * Scoped, read-only listing of the named-only (and waiting-for-pick) sources
 * this chat can already search (`context_search({ action: "named_sources" })`).
 *
 * Uses `resolvePolicySources` directly so it never widens access, never bypasses
 * project/sandbox boundaries, never reveals inaccessible sources, never mutates
 * connections, and always prints the exact ref value accepted by `sources: [...]`
 * (including a workspace's Fold `sourceId`/`fold:<slug>`, never its workspace UUID).
 */

import { listSources, type ContextSource } from "../../context-sources/service.js";
import { clipDescription } from "../../memory-space-registry/describe.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { foldSourceSlug } from "../context-search-providers.js";
import { resolvePolicySources } from "./policy.js";

type ListedNamedSource = {
  ref: string;
  kind: "memory space" | "workspace" | "Fold source";
  title: string;
  slug?: string;
  note?: string;
  description?: string;
};

function workspaceNamesById(workspaceIds: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  if (workspaceIds.length === 0) {
    return names;
  }
  try {
    const rows = getOrchestrationDb().prepare("SELECT id, name FROM workspaces").all() as Array<{
      id: string;
      name: string | null;
    }>;
    const wanted = new Set(workspaceIds);
    for (const row of rows) {
      if (wanted.has(row.id) && row.name?.trim()) {
        names.set(row.id, clipDescription(row.name, 80));
      }
    }
  } catch {
    // Best effort: fall back to the Fold source name.
  }
  return names;
}

function matchesQuery(entry: ListedNamedSource, needle: string): boolean {
  if (!needle) {
    return true;
  }
  const haystack = [entry.title, entry.ref, entry.slug ?? "", entry.kind, entry.description ?? "", entry.note ?? ""]
    .join("\n")
    .toLowerCase();
  return haystack.includes(needle);
}

function formatRow(entry: ListedNamedSource): string {
  const details = [
    entry.kind,
    ...(entry.slug ? [`slug: ${entry.slug}`] : []),
    ...(entry.note ? [entry.note] : []),
  ].join(", ");
  const desc = entry.description ? ` -- ${entry.description}` : "";
  return `- ${entry.title} | ref: ${entry.ref} (${details})${desc}`;
}

/**
 * List the named-only sources this chat may search by naming them in `sources`,
 * optionally filtered by a case-insensitive substring `query`.
 */
export function handleNamedSources(agentId: string, projectId?: string, query?: string): string {
  const policy = resolvePolicySources(agentId, {}, projectId, { kind: "agent" });
  if (policy.kind === "refused") {
    return policy.text;
  }

  const registeredById = new Map<string, ContextSource>(listSources().map((source) => [source.id, source]));
  const memoryBySourceId = new Map(policy.resourceSnapshot.memories.map((binding) => [binding.sourceId, binding]));
  const workspaceBySourceId = new Map(policy.resourceSnapshot.workspaces.map((binding) => [binding.sourceId, binding]));
  const workspaceNames = workspaceNamesById(
    (policy.namedOnlySourceIds ?? [])
      .map((id) => workspaceBySourceId.get(id)?.workspaceId)
      .filter((id): id is string => Boolean(id)),
  );

  const entries: ListedNamedSource[] = [];
  const seenRefs = new Set<string>();

  for (const sourceId of policy.namedOnlySourceIds ?? []) {
    const ref = policy.sourceRefs.get(sourceId) ?? sourceId;
    if (seenRefs.has(ref)) {
      continue;
    }
    seenRefs.add(ref);
    const source = registeredById.get(sourceId);
    const foldSlug = source ? foldSourceSlug(source) : undefined;
    const memory = memoryBySourceId.get(sourceId);
    const workspace = workspaceBySourceId.get(sourceId);
    if (memory) {
      const provenance = foldSlug ? policy.resourceSnapshot.memoryProvenanceByFoldSlug.get(foldSlug) : undefined;
      const rawTitle = memory.title ?? provenance?.title ?? source?.name ?? ref;
      const slug = provenance?.slug;
      entries.push({
        ref,
        kind: "memory space",
        title: clipDescription(rawTitle, 80) || ref,
        ...(slug && slug !== ref ? { slug: clipDescription(slug, 60) } : {}),
        ...(provenance?.summary ? { description: clipDescription(provenance.summary, 120) } : {}),
      });
    } else if (workspace) {
      const rawTitle = workspaceNames.get(workspace.workspaceId) ?? source?.name ?? ref;
      entries.push({
        ref,
        kind: "workspace",
        title: clipDescription(rawTitle, 80) || ref,
        ...(source?.description ? { description: clipDescription(source.description, 120) } : {}),
      });
    } else {
      const rawTitle = source?.name ?? ref;
      entries.push({
        ref,
        kind: "Fold source",
        title: clipDescription(rawTitle, 80) || ref,
        ...(source?.description ? { description: clipDescription(source.description, 120) } : {}),
      });
    }
  }

  for (const ref of policy.waitingForPick) {
    if (seenRefs.has(ref)) {
      continue;
    }
    seenRefs.add(ref);
    const labelled = policy.spaceLabels.get(ref);
    const title = labelled && labelled !== ref ? labelled.replace(/\s*\([^)]*\)$/, "") : ref;
    entries.push({
      ref,
      kind: "memory space",
      title: clipDescription(title, 80) || ref,
      note: "only when you pick it",
    });
  }

  if (entries.length === 0) {
    return "context_search: no named-only sources searchable from this chat.";
  }

  const trimmedQuery = typeof query === "string" ? query.trim() : "";
  const matched = trimmedQuery ? entries.filter((entry) => matchesQuery(entry, trimmedQuery.toLowerCase())) : entries;
  if (matched.length === 0) {
    return `context_search: 0 of ${entries.length} named-only sources matched ${JSON.stringify(clipDescription(trimmedQuery, 80))}. Omit \`query\` to list all ${entries.length}.`;
  }

  const usageHint = "pass any `ref` or `slug` below in `sources`, or `owner/repo` in `repos`";
  const heading = trimmedQuery
    ? `context_search: ${matched.length} of ${entries.length} named-only sources matching ${JSON.stringify(clipDescription(trimmedQuery, 80))} (${usageHint})`
    : `context_search: ${entries.length} named-only ${entries.length === 1 ? "source" : "sources"} searchable from this chat (${usageHint})`;
  return [heading, ...matched.map(formatRow)].join("\n");
}
