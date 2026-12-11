/**
 * Turning ranked results into the plain text the model reads.
 *
 * Every byte here is prompt-visible, which is why it is one module: the
 * provider tags, the Fold source labels, the grouped session block, the error
 * line and the query-provenance suffix all have to agree about what a row looks
 * like. Split out of `context-search.ts` on 2026-08-30. Bodies verbatim.
 */

import { LEGACY_FOLD_TAG_PREFIX, legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import { fromFoldPath } from "../canon/paths.js";
import { type MemoryProvenance } from "../context-sources/service.js";
import { labelledName } from "../memory-space-registry/space-label.js";
import { toChatReference } from "../sessions/chat-reference.js";
import { chatRowSpeaker } from "../sessions/chat-row-speaker.js";
import { chatDescription, chatFenceSender, fenceChatText, UNTRUSTED_CHAT_NOTICE } from "../sessions/public-chat.js";
import { cleanCandidateText, stripIndexHeader, textFromFirstMatch } from "./context-search-candidates.js";
import { MAX_SEARCH_SOURCES } from "./context-search-scope.js";
import {
  FOLD_FINAL_CAP,
  FOLD_SECTIONS_SHOWN,
  type FoldRootLocation,
  FULL_TEXT_CHAT_TYPES,
  MAX_SESSION_RESULTS_PER_CHAT,
  UnifiedResult,
  truncate,
} from "./context-search-shared.js";
import { fileRefOf } from "./space-ref-ids.js";

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

const FOLD_TAG_SLUG = new RegExp(`(?:^|\\+)${LEGACY_FOLD_TAG_PREFIX}([^+\\s]+)`);

export function foldProjectSlugFromProvider(provider: string): string | null {
  return FOLD_TAG_SLUG.exec(provider)?.[1] ?? null;
}

/** How many names a "not searched" list shows before it counts the rest. */
export const NAMES_SHOWN = 6;

/** Names joined, the first `NAMES_SHOWN` written out and the rest counted, so a long list costs a line. */
export function namesWithMore(names: readonly string[], shown = NAMES_SHOWN): string {
  return names.length <= shown
    ? names.join(", ")
    : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

/**
 * One `name (reason)` entry of a Skipped or Not searched list, with a memory
 * space's title beside its ref (`spaceLabelsOf`). An entry that already names
 * its spaces some other way is left as it is.
 */
export function labelledEntry(entry: string, labels: ReadonlyMap<string, string> | undefined): string {
  const match = /^(\S+) \((.+)\)$/.exec(entry);
  return match ? `${labelledName(match[1], labels)} (${match[2]})` : labelledName(entry, labels);
}

/** Row slug to the memory space ref its rows are shown by (`sources/space-refs.ts`). */
export type SpaceRefsBySlug = ReadonlyMap<string, string>;

/** A Fold row's file as its memory space's file ref, or null when its space has none or its path is not relative. */
function rowFileRef(result: UnifiedResult, refs: SpaceRefsBySlug | undefined): string | null {
  const slug = foldProjectSlugFromProvider(result.provider);
  const spaceRef = slug ? refs?.get(slug) : undefined;
  if (!spaceRef || !result.filePath || result.filePath.startsWith("/")) {
    return null;
  }
  const lines =
    result.lineStart == null
      ? undefined
      : `${result.lineStart}${result.lineEnd != null && result.lineEnd !== result.lineStart ? `-${result.lineEnd}` : ""}`;
  return fileRefOf(spaceRef, result.filePath, lines);
}

/** A provider tag with each memory space's `fold:<slug>` part shown by the space's ref. */
function withSpaceRef(provider: string, refs: SpaceRefsBySlug | undefined): string {
  if (!refs || refs.size === 0) {
    return provider;
  }
  return provider
    .split("+")
    .map((part) =>
      part.startsWith(LEGACY_FOLD_TAG_PREFIX) ? (refs.get(part.slice(LEGACY_FOLD_TAG_PREFIX.length)) ?? part) : part,
    )
    .join("+");
}

/** The one line a result set carries when any hit came from Fold. */
export const FOLD_SUMMARY_LABEL =
  "Fold hits are index summaries of each span, not the text: read path:lines before quoting a number, date, URL, quote or name.";
/** Its twin for full-text chat hits: the line a result set carries when any
 *  hit came from a chat's transcript. */
export const CHAT_SNIPPET_LABEL =
  "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened.";
/**
 * One line under the `[toolsets]` heading. A toolset attaches every schema it
 * holds for the rest of the chat, so the heading says when a group is worth
 * that and the rows stay plain (id, size, description).
 */
export const TOOLSETS_GROUP_NOTE =
  "  A toolset attaches every tool it holds for the rest of the chat: load one when the work ahead needs most of them, otherwise load the one tool by name.";

function isFoldProvider(provider: string): boolean {
  return provider.split("+").some((part) => part === "fold" || part.startsWith(LEGACY_FOLD_TAG_PREFIX));
}

function isFullTextChatHit(result: UnifiedResult): boolean {
  return (
    result.provider.split("+").includes("fts5") && result.type !== undefined && FULL_TEXT_CHAT_TYPES.has(result.type)
  );
}

export function formatResultProviderTag(
  result: UnifiedResult,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
  spaceRefs?: SpaceRefsBySlug,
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
  // A memory space with a ref is named by it alone; the ref says which space.
  if (foldSlug && spaceRefs?.has(foldSlug)) {
    return withSpaceRef(base, spaceRefs);
  }
  const memorySlug = foldSlug ? memoryProvenanceByFoldSlug.get(foldSlug)?.slug : undefined;
  return memorySlug ? `${base} memory-space:${memorySlug}` : base;
}

export function formatFoldSourceTag(
  foldSlug: string,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
  spaceRefs?: SpaceRefsBySlug,
): string {
  const ref = spaceRefs?.get(foldSlug);
  if (ref) {
    return ref;
  }
  const memorySlug = memoryProvenanceByFoldSlug.get(foldSlug)?.slug;
  return memorySlug ? `${legacyFoldTag(foldSlug)} memory-space:${memorySlug}` : legacyFoldTag(foldSlug);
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
    // Every row names its chat, the chat's agent and who said it (audit item
    // A3): the agent and whether the chat is public are the chat's, so the
    // first row's speaker answers for the group.
    const chat = matches[0].session!.speaker;
    const lineages = [...new Set(matches.flatMap((match) => (match.session?.lineage ? [match.session.lineage] : [])))];
    const sharedLineage = lineages.length === 1 ? lineages[0] : undefined;
    const titleSpeaker = chatRowSpeaker({
      sessionKey,
      docType: "session",
      publicChat: chat.publicChat,
      ...(chat.publicChatUnverified ? { publicChatUnverified: true } : {}),
    });
    if (titleSpeaker.untrusted) {
      // A title made from a stranger's words is theirs too: fenced, never a heading.
      lines.push(
        chat.publicChat
          ? `- ${chatDescription(chat).replace(/^a /, "")}`
          : `- chat of agent ${chat.agentId} with an external sender`,
      );
      lines.push(`  chat: ${toChatReference(sessionKey)}`);
      if (locator?.sessionTitle) {
        lines.push("  title:");
        pushIndented(lines, fenceChatText(title, chatFenceSender(titleSpeaker)), "    ");
      }
    } else {
      lines.push(`- ${title} (agent ${chat.agentId})`);
      lines.push(`  chat: ${toChatReference(sessionKey)}`);
    }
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
      const speaker = session.speaker;
      const marker = session.entryId
        ? [
            `aroundEntry=${session.entryId}`,
            ...(session.seq === undefined ? [] : [`seq=${session.seq}`]),
            ...(session.entryTs === undefined ? [] : [`entryTs=${session.entryTs}`]),
            ...(session.turnNo === undefined ? [] : [`turnNo=${session.turnNo}`]),
            ...(detail && !sharedLineage && session.lineage ? [`lineage=${session.lineage}`] : []),
          ].join(" ")
        : "no entry marker (session-level result)";
      // A row only meaning search found says so: its words may not appear in it at all.
      const byMeaning = match.matchedBy === "meaning" ? " | matched by meaning" : "";
      lines.push(`    - ${score ? `${score} | ` : ""}${speaker.label} | ${marker}${byMeaning}`);
      pushIndented(
        lines,
        speaker.untrusted ? fenceChatText(match.snippet, chatFenceSender(speaker)) : match.snippet,
        "      ",
      );
    }
    lines.push("");
  }
}

function pushIndented(lines: string[], text: string, indent: string): void {
  for (const line of text.split("\n")) {
    lines.push(line ? `${indent}${line}` : "");
  }
}

/**
 * Where each Fold source's files are on THIS host. A Memory Space's indexed
 * root is the runtime's own path. A GitHub or GitLab project's root is Fold's
 * clone inside its container, never a path here: it is named by its
 * repository. Any other root is Fold's view of a directory, mapped back through
 * the canon's `fromFoldPath`, never by statting (AGENTS.md: a path from another
 * service is not ours to stat); one that maps to nothing here exists only in
 * Fold. Raw mode's Roots block and ranked mode's identifiers both read this.
 */
export function foldRootLocations(
  sources: ReadonlyArray<{ slug: string; config: unknown }>,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, Pick<MemoryProvenance, "indexedRoot">>,
): Map<string, FoldRootLocation> {
  const roots = new Map<string, FoldRootLocation>();
  for (const { slug, config: raw } of sources) {
    const config = (raw ?? {}) as {
      provider?: string;
      rootPath?: string;
      remoteOwner?: string;
      remoteRepo?: string;
      remoteBranch?: string;
    };
    const indexedRoot = memoryProvenanceByFoldSlug.get(slug)?.indexedRoot;
    if (indexedRoot) {
      roots.set(slug, { kind: "local", path: indexedRoot });
    } else if (config.provider === "github" || config.provider === "gitlab") {
      roots.set(
        slug,
        config.remoteOwner && config.remoteRepo
          ? {
              kind: "repo",
              repo: `${config.remoteOwner}/${config.remoteRepo}${config.remoteBranch ? `@${config.remoteBranch}` : ""}`,
            }
          : { kind: "fold-only" },
      );
    } else {
      const local = config.rootPath?.trim() ? fromFoldPath(config.rootPath.trim()) : undefined;
      roots.set(slug, local ? { kind: "local", path: local } : { kind: "fold-only" });
    }
  }
  return roots;
}

/** A Roots line's text for one source: the host path, or how to open its files. */
function formatFoldRoot(slug: string, location: FoldRootLocation | undefined, ref?: string): string {
  const read = `files open with context_search({ action: "read", source: "${ref ?? legacyFoldTag(slug)}", path, lines })`;
  if (location?.kind === "local") {
    return location.path;
  }
  return location?.kind === "repo" ? `${location.repo}: ${read}` : read;
}

/** Today's snippet lengths for the full-text rows that show matched text. */
const FULL_TEXT_ROW_LIMITS: Record<string, number> = { job: 180, task: 160, workspace_file: 160 };

/**
 * A full-text job, task or workspace file row shows the matched text the index
 * returned, read the way ranked mode reads it (#827): the search indexer's
 * header block stripped from a workspace file (`stripIndexHeader`, with the
 * workspace's own lines when known), highlights and markup removed, from just
 * before the first match. A job or task keeps its title in front
 * (`<title>: <matched text>`) and a task its agent after; a workspace file's
 * title is its file name, already in the path, so it shows the matched text
 * alone. With no matched text (or, for a file, none left once the header is
 * gone) the row keeps the snippet it had.
 */
export function fullTextRowSnippet(
  result: UnifiedResult,
  workspaceHeaders?: ReadonlyMap<string, readonly string[]>,
): string {
  const limit = result.type ? FULL_TEXT_ROW_LIMITS[result.type] : undefined;
  const rank = result.rank;
  if (!limit || !rank?.matchedText || !result.provider.split("+").includes("fts5")) {
    return result.snippet;
  }
  if (result.type === "workspace_file") {
    const rest = stripIndexHeader(
      rank.matchedText,
      rank.workspacePath ?? "",
      rank.workspaceId ? workspaceHeaders?.get(rank.workspaceId) : undefined,
    );
    const matched = /<mark>/.test(rest) ? textFromFirstMatch(rest) : "";
    return matched ? truncate(matched, limit) : result.snippet;
  }
  const matched = textFromFirstMatch(rank.matchedText);
  if (!matched) {
    return result.snippet;
  }
  const title = cleanCandidateText(rank.title);
  const row = truncate(title ? `${title}: ${matched}` : matched, limit);
  return result.type === "task" && rank.assignee ? `${row} (agent: ${rank.assignee})` : row;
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
  /** Prominent per-repo and timeout status lines shown near the top (never in the footer). */
  statusLines?: readonly string[];
  /** Strands that ran and matched nothing (#676). A Fold source carries the
   *  project reference it was searched against. */
  emptyStrands?: string[];
  /** Strands that returned rows which no longer appear in the display (#676),
   *  cut by the result cap that `limit` sets. */
  droppedStrands?: string[];
  /** Fold strands whose rows fitted the result cap and were then cut by the
   *  Fold row cap or the weak-row limit, which `limit` does not raise. */
  foldCappedStrands?: string[];
  /** Other strands cut after the result cap, by their kind's own cap or score
   *  floor (Forge templates, the rows of one chat). */
  kindCappedStrands?: string[];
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
  /** Where each Fold source's files are, keyed by the slug rendered in result
   *  tags (`foldRootLocations`). */
  foldRoots: ReadonlyMap<string, FoldRootLocation>;
  /** Workspace id -> the lines the search indexer writes above its files'
   *  text, for full-text workspace file rows. */
  workspaceHeaders?: ReadonlyMap<string, readonly string[]>;
  detail: boolean;
  /** Provenance captured with the same resource facts used by source policy. */
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>;
  /** The memory spaces' refs, by row slug: a space's rows are shown by its ref. */
  spaceRefs?: SpaceRefsBySlug;
  /** Each memory space's shown name with its title beside it, for the lines that list spaces. */
  spaceLabels?: ReadonlyMap<string, string>;
  /** What to do about the sources the limit left out, where the project's connections are not the cause. */
  trimmedAdvice?: string;
  /** Each memory space row shown by its file ref, and no host root: for a reader that opens no host path. */
  refRows?: boolean;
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

  if (opts.statusLines && opts.statusLines.length > 0) {
    lines.push(...opts.statusLines);
    lines.push("");
  }

  if (opts.trimmedSources && opts.trimmedSources.length > 0) {
    const searched = opts.searchedSourceCount ?? MAX_SEARCH_SOURCES;
    const total = searched + opts.trimmedSources.length;
    lines.push(
      `⚠️ SOURCES TRIMMED: searched ${searched}/${total} by priority; skipped ${namesWithMore(opts.trimmedSources.map((name) => labelledName(name, opts.spaceLabels)))}. ` +
        (opts.trimmedAdvice ?? `Trim this project's connections or pin a smaller available sources:[...] list.`),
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
          `[${opts.spaceRefs?.get(info.foldProject) ?? `${legacyFoldTag(info.foldProject)} memory-space:${info.slug}`}] ${info.title ?? info.slug} (${info.audience})${info.summary ? ` — ${info.summary}` : ""}`,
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

  if (opts.results.some(isFullTextChatHit)) {
    // The same rule for a chat (2026-09-29): a row is a snippet of the matching
    // messages, cut short, and a chat's list stops at a few. An agent on mai
    // summed a week from such rows and called it complete. One line for the
    // set, not one per hit; the chat reference is on every row.
    lines.push(CHAT_SNIPPET_LABEL);
    lines.push("");
  }

  if (opts.results.some((result) => result.session?.speaker.untrusted)) {
    // Said once for the set: fenced chat text is somebody else's words.
    lines.push(UNTRUSTED_CHAT_NOTICE);
    lines.push("");
  }

  const resultGroups = new Map<string, UnifiedResult[]>();
  for (const result of opts.results) {
    const providerTag = formatResultProviderTag(result, opts.memoryProvenanceByFoldSlug, opts.spaceRefs);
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
      lines.push(`- ${score ? `${score} | ` : ""}${(opts.refRows ? rowFileRef(r, opts.spaceRefs) : null) ?? r.path}`);
      const snippet = fullTextRowSnippet(r, opts.workspaceHeaders);
      if (snippet.includes("\n")) {
        // Multi-line snippet (verbose template sections, catalogue listings):
        // render as an indented block so the markdown structure survives.
        for (const snippetLine of snippet.split("\n")) {
          lines.push(snippetLine ? `  ${snippetLine}` : "");
        }
      } else {
        lines.push(`  ${snippet}`);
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
  if (opts.foldCappedStrands && opts.foldCappedStrands.length > 0) {
    lines.push(
      `Not shown (Fold row cap): ${opts.foldCappedStrands.join(", ")} -- matched, then trimmed: a search shows at most ${FOLD_FINAL_CAP} Fold rows from sources it does not name, and \`limit\` does not raise that. Name a source in \`sources\` to see its rows.`,
    );
    lines.push("");
  }
  if (opts.kindCappedStrands && opts.kindCappedStrands.length > 0) {
    lines.push(
      `Not shown (score floor or per-kind cap): ${opts.kindCappedStrands.join(", ")} -- matched, then held back by that kind's own cap, which \`limit\` does not raise.`,
    );
    lines.push("");
  }

  // Skipped providers (shared across buckets)
  if (opts.skipped.length > 0) {
    lines.push(`Skipped: ${opts.skipped.map((entry) => labelledEntry(entry, opts.spaceLabels)).join(", ")}`);
    lines.push("");
  }

  // Each root as the agent can use it: a host path, or the read action for
  // files only Fold holds (a repository's clone, any root with no copy here),
  // never Fold's container path (#827).
  const roots = new Map<string, string>();
  for (const result of opts.results) {
    if (!result.filePath) {
      continue;
    }
    const foldSlug = foldProjectSlugFromProvider(result.provider);
    if (!foldSlug) {
      continue;
    }
    const label = formatFoldSourceTag(foldSlug, opts.memoryProvenanceByFoldSlug, opts.spaceRefs);
    if (opts.refRows && opts.spaceRefs?.has(foldSlug)) {
      continue;
    }
    if (!roots.has(label)) {
      roots.set(label, formatFoldRoot(foldSlug, opts.foldRoots.get(foldSlug), opts.spaceRefs?.get(foldSlug)));
    }
  }
  if (roots.size > 0) {
    lines.push("Roots (Fold file paths above are relative):");
    for (const [label, root] of roots) {
      lines.push(`  [${label}] ${root}`);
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
