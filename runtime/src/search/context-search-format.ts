/**
 * Turning ranked results into the plain text the model reads.
 *
 * Every byte here is prompt-visible, which is why it is one module: the
 * provider tags, the Fold source labels, the grouped session block, the error
 * line and the query-provenance suffix all have to agree about what a row looks
 * like. Split out of `context-search.ts` on 2026-08-30. Bodies verbatim.
 */

import { type MemoryProvenance } from "../context-sources/service.js";
import { toChatReference } from "../sessions/chat-reference.js";
import { MAX_SEARCH_SOURCES } from "./context-search-scope.js";
import { FOLD_SECTIONS_SHOWN, MAX_SESSION_RESULTS_PER_CHAT, UnifiedResult, truncate } from "./context-search-shared.js";

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

export function foldProjectSlugFromProvider(provider: string): string | null {
  return /(?:^|\+)fold:([^+\s]+)/.exec(provider)?.[1] ?? null;
}

/** The one line a result set carries when any hit came from Fold. */
export const FOLD_SUMMARY_LABEL =
  "Fold hits are index summaries of each span, not the text: read path:lines before quoting a number, date, URL, quote or name.";
/**
 * One line under the `[toolsets]` heading. A toolset attaches every schema it
 * holds for the rest of the chat, so the heading says when a group is worth
 * that and the rows stay plain (id, size, description).
 */
export const TOOLSETS_GROUP_NOTE =
  "  A toolset attaches every tool it holds for the rest of the chat: load one when the work ahead needs most of them, otherwise load the one tool by name.";

function isFoldProvider(provider: string): boolean {
  return provider.split("+").some((part) => part === "fold" || part.startsWith("fold:"));
}

export function formatResultProviderTag(
  result: UnifiedResult,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
): string {
  if (result.provider.split("+").includes("fts5") && result.session) {
    return "fts5:sessions";
  }
  // Toolset rows ride the tools provider (same bucket, same cap) but file
  // under their own heading, so a group is never mistaken for a tool.
  if (result.provider === "tools" && result.type === "toolset") {
    return "toolsets";
  }
  const base = result.type && result.provider === "fts5" ? `${result.provider}:${result.type}` : result.provider;
  const foldSlug = foldProjectSlugFromProvider(result.provider);
  const memorySlug = foldSlug ? memoryProvenanceByFoldSlug.get(foldSlug)?.slug : undefined;
  return memorySlug ? `${base} memory-space:${memorySlug}` : base;
}

export function formatFoldSourceTag(
  foldSlug: string,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
): string {
  const memorySlug = memoryProvenanceByFoldSlug.get(foldSlug)?.slug;
  return memorySlug ? `fold:${foldSlug} memory-space:${memorySlug}` : `fold:${foldSlug}`;
}

export function appendSessionResultGroups(
  lines: string[],
  results: UnifiedResult[],
  multi: boolean,
  detail: boolean,
): void {
  const groups = new Map<string, UnifiedResult[]>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey) {
      continue;
    }
    const group = groups.get(sessionKey);
    if (group) {
      group.push(result);
    } else {
      groups.set(sessionKey, [result]);
    }
  }

  for (const [sessionKey, matches] of groups) {
    const locator = matches.find((match) => match.session?.sessionTitle)?.session;
    const title = truncate(locator?.sessionTitle ?? "Untitled chat", 120);
    const agentLabel = locator?.agentId ? ` (${locator.agentId})` : "";
    const lineages = [...new Set(matches.flatMap((match) => (match.session?.lineage ? [match.session.lineage] : [])))];
    const sharedLineage = lineages.length === 1 ? lineages[0] : undefined;
    lines.push(`- ${title}${agentLabel}`);
    lines.push(`  chat: ${toChatReference(sessionKey)}`);
    if (detail && sharedLineage) {
      lines.push(`  lineage: ${sharedLineage}`);
    }
    // The count line earns its place only when the chat's list was cut: a
    // chat with three matches shown in full needs no header over them.
    const matchTotal = matches.find((match) => match.session?.matchTotal)?.session?.matchTotal ?? matches.length;
    if (matchTotal > matches.length) {
      lines.push(
        `  matches: ${matches.length} of ${matchTotal} shown (${MAX_SESSION_RESULTS_PER_CHAT} per chat at most)`,
      );
    }
    for (const match of matches) {
      const session = match.session!;
      const score = multi
        ? formatQueryMatches(match.queryMatches).trim()
        : match.score != null
          ? match.score.toFixed(2)
          : "";
      const kind = session.role ?? match.type ?? "session";
      const marker = session.entryId
        ? [
            `aroundEntry=${session.entryId}`,
            ...(session.seq === undefined ? [] : [`seq=${session.seq}`]),
            ...(session.entryTs === undefined ? [] : [`entryTs=${session.entryTs}`]),
            ...(session.turnNo === undefined ? [] : [`turnNo=${session.turnNo}`]),
            ...(detail && !sharedLineage && session.lineage ? [`lineage=${session.lineage}`] : []),
          ].join(" ")
        : "no entry marker (session-level result)";
      lines.push(`    - ${score ? `${score} | ` : ""}${kind} | ${marker}`);
      for (const snippetLine of match.snippet.split("\n")) {
        lines.push(snippetLine ? `      ${snippetLine}` : "");
      }
    }
    lines.push("");
  }
}

export function formatResults(opts: {
  buckets: Array<{
    query?: string;
    keywords?: string;
    results: UnifiedResult[];
    errors: string[];
  }>;
  /** Canonical display rows after cross-query aggregation. */
  results: UnifiedResult[];
  /** Strands that did not run, each with its reason. */
  skipped: string[];
  /** Strands that ran and matched nothing (#676). A Fold source carries the
   *  project reference it was searched against. */
  emptyStrands?: string[];
  /** Strands that returned rows which no longer appear in the display (#676). */
  droppedStrands?: string[];
  elapsed: number;
  agentId: string;
  /** Sub-searches shed by gate admission deadline (backend at capacity). */
  backpressureSkips?: number;
  /** Source ids dropped by the MAX_SEARCH_SOURCES priority trim. */
  trimmedSources?: string[];
  /** Fold sources actually searched. The caller's own Spaces are free of the
   *  ceiling, so this is not always MAX_SEARCH_SOURCES and the count has to be
   *  the measured one for "searched N/M" to stay true. */
  searchedSourceCount?: number;
  /** Registered Fold roots, keyed by the slug rendered in result tags. */
  foldRootPathBySlug: ReadonlyMap<string, string>;
  detail: boolean;
  /** Provenance captured with the same resource facts used by source policy. */
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>;
}): string {
  const lines: string[] = [];
  const multi = opts.buckets.length > 1;

  // Header summarises all buckets
  const queryStr = opts.buckets
    .map((b) => {
      const parts: string[] = [];
      if (b.query) {
        parts.push(`"${b.query}"`);
      }
      if (b.keywords && b.keywords !== b.query) {
        parts.push(`kw:"${b.keywords}"`);
      }
      return parts.join(" + ");
    })
    .filter(Boolean)
    .join(" | ");

  const totalResults = opts.results.length;
  const sessionResults = opts.results.filter((result) => result.session?.sessionKey);
  const sessionChatCount = new Set(sessionResults.map((result) => result.session!.sessionKey)).size;
  const topLevelResults = totalResults - sessionResults.length + sessionChatCount;
  const totalErrors = opts.buckets.reduce((n, b) => n + b.errors.length, 0);

  const flags: string[] = [];
  flags.push(`${opts.elapsed}ms`);
  if (multi) {
    flags.push(`${opts.buckets.length} queries`);
  }
  if (sessionResults.length === totalResults && sessionResults.length > 0) {
    flags.push(
      `${sessionChatCount} ${sessionChatCount === 1 ? "chat" : "chats"}, ` +
        `${sessionResults.length} matching ${sessionResults.length === 1 ? "message" : "messages"}`,
    );
  } else {
    flags.push(`${topLevelResults} results`);
    if (sessionResults.length > 0) {
      flags.push(
        `${sessionChatCount} session ${sessionChatCount === 1 ? "chat" : "chats"}, ` +
          `${sessionResults.length} matching ${sessionResults.length === 1 ? "message" : "messages"}`,
      );
    }
  }
  if (totalErrors > 0) {
    flags.push(`${totalErrors} error(s)`);
  }
  if (opts.backpressureSkips) {
    flags.push(`${opts.backpressureSkips} skipped (backpressure)`);
  }

  lines.push(`context_search: ${queryStr} | ${flags.join(" | ")}`);
  lines.push("");

  if (opts.trimmedSources && opts.trimmedSources.length > 0) {
    const searched = opts.searchedSourceCount ?? MAX_SEARCH_SOURCES;
    const total = searched + opts.trimmedSources.length;
    lines.push(
      `⚠️ SOURCES TRIMMED: searched ${searched}/${total} by priority; skipped ${opts.trimmedSources.join(", ")}. ` +
        `Trim this project's connections or pin a smaller available sources:[...] list.`,
    );
    lines.push("");
  }

  const allResults = opts.results;

  // Memory-system provenance — ONE light line, and only when it adds info:
  // a hit from another agent's memory, a shared system, or a PUBLIC one (trust
  // boundary). Skip the agent's own internal memory (obvious) so this stays
  // cheap on a heavily-used tool. Keyed to the `[fold:<slug>]` result tags.
  const provenance = opts.memoryProvenanceByFoldSlug;
  if (provenance.size > 0) {
    const seen = new Map<string, MemoryProvenance>();
    for (const r of allResults) {
      const foldSlug = foldProjectSlugFromProvider(r.provider);
      if (!foldSlug) {
        continue;
      }
      const info = provenance.get(foldSlug);
      if (!info) {
        continue;
      }
      const ownInternal = info.audience === "internal" && info.owners.includes(opts.agentId);
      if (!ownInternal) {
        seen.set(info.slug, info);
      }
    }
    if (seen.size > 0) {
      const labels = [...seen.values()].map(
        (info) =>
          `[fold:${info.foldProject} memory-space:${info.slug}] ${info.title ?? info.slug} (${info.audience})${info.summary ? ` — ${info.summary}` : ""}`,
      );
      lines.push(`Memory sources: ${labels.join(" · ")}`);
      lines.push("");
    }
  }

  if (multi) {
    lines.push(`--- Aggregated results (${topLevelResults}) ---`);
    lines.push("");
  }

  if (opts.results.some((result) => result.provider.split("+").includes("skills"))) {
    lines.push("Skill matches are candidates. Load only those whose descriptions fit this task.");
    lines.push("");
  }

  if (opts.results.some((result) => isFoldProvider(result.provider))) {
    // Operator ruling 2026-09-12: a Fold hit is the index's summary of a span,
    // not the span. Summaries drop the specifics (measured 7/20 versus 17/20
    // fact questions against the source), so the one line every result set
    // carries is the instruction to read before quoting one. Nothing is
    // expanded here: the agent has the read tool and the line range.
    lines.push(FOLD_SUMMARY_LABEL);
    lines.push("");
  }

  const resultGroups = new Map<string, UnifiedResult[]>();
  for (const result of opts.results) {
    const providerTag = formatResultProviderTag(result, opts.memoryProvenanceByFoldSlug);
    const group = resultGroups.get(providerTag);
    if (group) {
      group.push(result);
    } else {
      resultGroups.set(providerTag, [result]);
    }
  }

  for (const [providerTag, results] of resultGroups) {
    lines.push(`[${providerTag}]`);
    if (providerTag === "toolsets") {
      lines.push(TOOLSETS_GROUP_NOTE);
    }
    if (providerTag === "fts5:sessions") {
      appendSessionResultGroups(lines, results, multi, opts.detail);
      continue;
    }
    for (const r of results) {
      const score = multi ? formatQueryMatches(r.queryMatches).trim() : r.score != null ? r.score.toFixed(2) : "";
      lines.push(`- ${score ? `${score} | ` : ""}${r.path}`);
      if (r.snippet.includes("\n")) {
        // Multi-line snippet (verbose template sections, catalogue listings):
        // render as an indented block so the markdown structure survives.
        for (const snippetLine of r.snippet.split("\n")) {
          lines.push(snippetLine ? `  ${snippetLine}` : "");
        }
      } else {
        lines.push(`  ${r.snippet}`);
      }
      // Same-file sections Fold grouped under this hit: list the extra spans so
      // the agent can read each directly instead of re-searching the file.
      // Most relevant first, trimmed to a few; note the overflow so the agent
      // knows more exist without us flooding the result line. When sections
      // carry snippets, one span per line so the agent can pick the right one
      // before reading; otherwise the compact single-line span list.
      if (r.sections && r.sections.length > 0) {
        const ordered = [...r.sections].toSorted((a, b) => (b.score ?? -1) - (a.score ?? -1));
        const shown = ordered.slice(0, FOLD_SECTIONS_SHOWN);
        const overflow = ordered.length > shown.length ? ` (+${ordered.length - shown.length} more)` : "";
        if (shown.some((s) => s.snippet)) {
          lines.push(`  ↳ also in this file${overflow}:`);
          for (const s of shown) {
            const sectionScore = s.score != null ? ` ${s.score.toFixed(2)}` : "";
            lines.push(`    ${s.range}${sectionScore}${s.snippet ? ` — ${s.snippet}` : ""}`);
          }
        } else {
          const spans = shown.map((s) => `${s.range}${s.score != null ? ` ${s.score.toFixed(2)}` : ""}`).join(", ");
          lines.push(`  ↳ also in this file: ${spans}${overflow}`);
        }
      }
      lines.push("");
    }
  }

  for (let i = 0; i < opts.buckets.length; i++) {
    for (const error of opts.buckets[i].errors) {
      lines.push(multi ? `[query ${i + 1}] ${error}` : error);
      lines.push("");
    }
  }

  // Every strand the call asked for is accounted for here or above: it
  // produced rows, it failed on an error line, it ran and matched nothing, or
  // it never ran and says why. Before #676 a source could do none of those and
  // the answer still read as a success.
  if (opts.emptyStrands && opts.emptyStrands.length > 0) {
    lines.push(`No matches: ${opts.emptyStrands.join(", ")}`);
    lines.push("");
  }
  if (opts.droppedStrands && opts.droppedStrands.length > 0) {
    lines.push(
      `Not shown (result cap): ${opts.droppedStrands.join(", ")} -- matched, then trimmed. Raise \`limit\` or narrow \`sources\` to see them.`,
    );
    lines.push("");
  }

  // Skipped providers (shared across buckets)
  if (opts.skipped.length > 0) {
    lines.push(`Skipped: ${opts.skipped.join(", ")}`);
    lines.push("");
  }

  const roots = new Map<string, string | null>();
  for (const result of opts.results) {
    if (!result.filePath) {
      continue;
    }
    const foldSlug = foldProjectSlugFromProvider(result.provider);
    if (!foldSlug) {
      continue;
    }
    const label = formatFoldSourceTag(foldSlug, opts.memoryProvenanceByFoldSlug);
    const rootPath =
      opts.memoryProvenanceByFoldSlug.get(foldSlug)?.indexedRoot ?? opts.foldRootPathBySlug.get(foldSlug) ?? null;
    if (!roots.has(label) || (roots.get(label) === null && rootPath !== null)) {
      roots.set(label, rootPath);
    }
  }
  if (roots.size > 0) {
    lines.push("Roots (Fold file paths above are relative):");
    for (const [label, rootPath] of roots) {
      lines.push(`  [${label}] ${rootPath ?? "(unavailable; do not guess)"}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

export function formatError(message: string): string {
  return `context_search: error | ${message}`;
}

/** Compact query provenance for an aggregated row. Unscored single-query
 * matches stay unlabelled; convergence and provider scores remain visible. */
export function formatQueryMatches(matches: UnifiedResult["queryMatches"]): string {
  if (!matches || matches.length === 0) {
    return "";
  }
  const hasScore = matches.some((match) => match.score != null);
  if (matches.length === 1 && !hasScore) {
    return "";
  }
  return ` ${matches
    .map((match) => (match.score == null ? `q${match.angle + 1}` : `q${match.angle + 1}:${match.score.toFixed(2)}`))
    .join(" ")}`;
}
