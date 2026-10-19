import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import {
  createLiteralLineMatcher,
  createSearchBudget,
  MAX_SEARCH_LINE_CHARS,
  type SearchBudget,
  type SearchLineMatcher,
} from "./pi-tools.search-match.js";
import { createRegexLineMatcher } from "./pi-tools.search-regex.js";
import { listSearchFiles, scanFiles, type SearchScanResult } from "./pi-tools.search-scan.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import { assertSandboxPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { jsonResult } from "./tools/common.js";

/**
 * `sandbox_search` -- workspace-scoped filename + content search for JAILED agents.
 *
 * Jailed agents have no search today (files_search / context_search are denied by
 * the jail floor). This gives them one: it enumerates regular files under their
 * workspace via the fs-bridge's optional listFiles op (find/-type f, symlinks
 * excluded), then reads + matches each through bridge.readFile -- which re-anchors
 * the sandbox boundary per file, so search can only ever surface files the agent
 * could already `read`. The agent's query is matched in JS; it never reaches a
 * shell, so there is no command-injection surface.
 *
 * LITERAL TEXT UNLESS THE CALLER SAYS OTHERWISE. A regular expression is code the
 * caller runs, and on a public link the caller is anybody: one backtracking
 * pattern froze the whole gateway (sandbox audit, 2026-10-19). So the tool
 * matches plain case-insensitive text, and only `allowRegex`, which the
 * construction site sets for an unjailed agent's own chats, offers regex, run off
 * the gateway's thread (`pi-tools.search-regex.ts`).
 *
 * Bounds (jailed agents run on small workspaces; these keep a hostile query cheap;
 * the file limits live in `pi-tools.search-scan.ts`):
 *   - scans at most FILE_SCAN_CAP files, skips files larger than MAX_FILE_BYTES,
 *   - skips binary files (NUL sniff), caps hits at the request `limit`,
 *   - refuses a query longer than MAX_SEARCH_QUERY_CHARS, and matches only the
 *     first MAX_SEARCH_LINE_CHARS of a line,
 *   - stops at SEARCH_DEADLINE_MS or the caller's cancel, checked between lines,
 *   - truncates each snippet to SNIPPET_MAX chars.
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Longer than any phrase worth searching for, and short enough that a scan of a clipped line stays cheap. */
export const MAX_SEARCH_QUERY_CHARS = 256;
/** One search's wall-clock budget, file reads included. A search that runs out returns what it found. */
const SEARCH_DEADLINE_MS = 10_000;

const REGEX_UNAVAILABLE_NOTE =
  "Regular expressions are not available here: the query was matched as literal text (case-insensitive).";
const REGEX_BUSY_NOTE =
  "Regular expressions are busy on this instance right now, so the query was matched as literal text (case-insensitive): try the pattern again shortly.";
const NO_HITS_NOTE =
  "No matches -- but this searched ONLY your own workspace files. Knowledge bases and shared workspaces are NOT searched by this tool: use sandbox_memory_search({ query }) for granted memory systems, and sandbox_search_get_file to list/read granted files.";

function buildSchema(allowRegex: boolean) {
  return Type.Object({
    query: Type.String({
      description: allowRegex
        ? `Text to search for in file names and file contents, or a regular expression when \`regex\` is true (at most ${MAX_SEARCH_QUERY_CHARS} characters).`
        : `Literal text to search for in file names and file contents, case-insensitive (at most ${MAX_SEARCH_QUERY_CHARS} characters).`,
      minLength: 1,
      maxLength: MAX_SEARCH_QUERY_CHARS,
    }),
    path: Type.Optional(
      Type.String({
        description:
          "Optional workspace-relative sub-directory to scope the search to (default: the whole workspace). Cannot escape the workspace.",
      }),
    ),
    regex: Type.Optional(
      Type.Boolean({
        description: allowRegex
          ? "Treat `query` as a regular expression instead of a literal substring (default false). Always case-insensitive."
          : "Not available here: regular expressions are not supported, and `query` is always matched as literal text.",
      }),
    ),
    limit: Type.Optional(
      Type.Number({
        description: `Maximum number of hits to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
      }),
    ),
  });
}

type SandboxSearchToolParams = {
  root: string;
  bridge: SandboxFsBridge;
  /** Offer regular expressions. Only for an unjailed agent's own chats; absent means literal text only. */
  allowRegex?: boolean;
  /** The search's wall-clock budget; SEARCH_DEADLINE_MS unless a test narrows it. */
  deadlineMs?: number;
  /** The clock the budget is measured on. */
  now?: () => number;
};

type ChosenMatcher = { matcher: SearchLineMatcher; matchedAs: "literal" | "regex"; fallbackNote?: string };

/**
 * The matcher a search runs with: regex when it was asked for, offered and a
 * slot is free, literal text otherwise, with the sentence saying why. Null for
 * a pattern RegExp refuses.
 */
function chooseMatcher(params: {
  query: string;
  regexRequested: boolean;
  allowRegex: boolean;
  budget: SearchBudget;
}): ChosenMatcher | null {
  const { query, budget } = params;
  if (params.regexRequested && params.allowRegex) {
    const compiled = createRegexLineMatcher(query, budget);
    if (compiled.ok) {
      return { matcher: compiled.matcher, matchedAs: "regex" };
    }
    if (compiled.reason === "invalid") {
      return null;
    }
    return { matcher: createLiteralLineMatcher(query, budget), matchedAs: "literal", fallbackNote: REGEX_BUSY_NOTE };
  }
  return {
    matcher: createLiteralLineMatcher(query, budget),
    matchedAs: "literal",
    ...(params.regexRequested ? { fallbackNote: REGEX_UNAVAILABLE_NOTE } : {}),
  };
}

/** The sentences a result carries beside its hits, joined into its `note`. */
function resultNotes(params: {
  fallbackNote: string | undefined;
  timedOut: boolean;
  usedRegex: boolean;
  deadlineMs: number;
  scan: SearchScanResult;
}): string[] {
  const notes: string[] = [];
  if (params.fallbackNote) {
    notes.push(params.fallbackNote);
  }
  if (params.timedOut) {
    notes.push(
      `The search stopped at its ${params.deadlineMs / 1000} s limit, and these are the hits found until then: narrow it with \`path\`${params.usedRegex ? " or use a simpler pattern" : ""}.`,
    );
  }
  if (params.scan.longLinesClipped > 0) {
    notes.push(
      `Lines longer than ${MAX_SEARCH_LINE_CHARS} characters were searched in their first ${MAX_SEARCH_LINE_CHARS} characters only.`,
    );
  }
  // Empty results must say what was (and was NOT) searched: this tool is
  // hard-scoped to the agent's own workspace, and jailed agents' knowledge
  // bases live elsewhere (served by the host-side proxy tools). A bare
  // `hits: []` reads as "that knowledge does not exist" and sent live
  // support agents chasing nothing (incident 2026-07-03).
  if (params.scan.hits.length === 0) {
    notes.push(NO_HITS_NOTE);
  }
  return notes;
}

export function createSandboxedSearchTool(params: SandboxSearchToolParams): AnyAgentTool {
  const allowRegex = params.allowRegex === true;
  const deadlineMs = params.deadlineMs ?? SEARCH_DEADLINE_MS;
  const now = params.now ?? Date.now;
  const tool: AnyAgentTool = {
    name: "sandbox_search",
    label: "Search Workspace",
    description:
      "Search YOUR OWN workspace for text in file names and file contents. Returns matching files with line numbers and snippets. " +
      (allowRegex
        ? "Set regex: true to match a case-insensitive regular expression. "
        : "The query is matched as literal text, case-insensitive: regular expressions are not available here. ") +
      "This never sees knowledge bases or shared workspaces granted to you -- search those with sandbox_memory_search and read them with sandbox_search_get_file.",
    parameters: buildSchema(allowRegex),
    execute: async (_toolCallId, rawArgs, signal): Promise<AgentToolResult<unknown>> => {
      const args = (rawArgs ?? {}) as {
        query?: unknown;
        path?: unknown;
        regex?: unknown;
        limit?: unknown;
      };
      const query = typeof args.query === "string" ? args.query : "";
      if (!query.trim()) {
        return jsonResult({ ok: false, error: "missing_query", message: "query is required" });
      }
      // The schema says so too, but some providers strip `maxLength` before
      // the model sees it, and argument validation is the runner's: any other
      // caller of execute would bring the query here unchecked.
      if (query.length > MAX_SEARCH_QUERY_CHARS) {
        return jsonResult({
          ok: false,
          error: "query_too_long",
          message: `query is longer than ${MAX_SEARCH_QUERY_CHARS} characters`,
        });
      }
      const subPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      const regexRequested = args.regex === true;
      const limit = Math.min(
        MAX_LIMIT,
        Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : DEFAULT_LIMIT),
      );

      // Defence in depth: the bridge jails path resolution, but reject an escaping
      // sub-path up front rather than listing from outside the workspace.
      if (subPath) {
        try {
          await assertSandboxPath({ filePath: subPath, cwd: params.root, root: params.root });
        } catch {
          return jsonResult({
            ok: false,
            error: "path_escapes_workspace",
            message: `path is outside the workspace: ${subPath}`,
          });
        }
      }

      if (typeof params.bridge.listFiles !== "function") {
        return jsonResult({
          ok: false,
          error: "search_unavailable",
          message: "search is not supported on this sandbox backend",
        });
      }

      const budget = createSearchBudget({ timeoutMs: deadlineMs, now, signal });
      const chosen = chooseMatcher({ query, regexRequested, allowRegex, budget });
      if (!chosen) {
        return jsonResult({
          ok: false,
          error: "invalid_regex",
          message: `not a valid regular expression: ${query}`,
        });
      }
      const { matcher } = chosen;

      try {
        const workspace = { root: params.root, bridge: params.bridge };
        const listing = await listSearchFiles(workspace, subPath ?? ".", budget);
        if (!listing.ok) {
          return jsonResult({ ok: false, error: "list_failed", message: listing.message });
        }

        const scan = await scanFiles({ workspace, files: listing.files, matcher, budget, limit });
        const timedOut = scan.stopped && signal?.aborted !== true;
        const notes = resultNotes({
          fallbackNote: chosen.fallbackNote,
          timedOut,
          usedRegex: chosen.matchedAs === "regex",
          deadlineMs,
          scan,
        });
        return jsonResult({
          ok: true,
          query,
          matchedAs: chosen.matchedAs,
          hits: scan.hits,
          filesScanned: scan.filesScanned,
          truncated: scan.truncated,
          ...(timedOut ? { timedOut } : {}),
          ...(scan.longLinesClipped > 0 ? { longLinesClipped: scan.longLinesClipped } : {}),
          ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
        });
      } finally {
        await matcher.close();
      }
    },
  };
  return tool;
}
