import { z } from "zod";
import { McpToolError, defineMcpTool, type McpToolDefinition } from "../tool-definition.js";

/**
 * Owned by lane 3 (memory) of private-repo/1p/plans/easy-mcp/PLAN.md: memory_search, memory_read.
 *
 * Both are thin calls onto `memory_systems.*` RPCs, so a harness reaches Fold
 * only through Player One, only through one search, and only for a Memory Space:
 * Fold's own admin surface (projects, reindex, memories, providers) is never
 * reachable from here (decision 1).
 */

/** What `memory_systems.context_search` answers with `format: "hits"`. */
type MemoryHitsAnswer = {
  hits?: Array<{
    space?: string;
    file_path?: string;
    line_start?: number;
    line_end?: number;
    score?: number;
    snippet?: string;
  }>;
  searched_spaces?: string[];
  skipped_spaces?: string[];
  unsearched_spaces?: string[];
};

/** What `memory_systems.read_file` answers. */
type MemoryFileAnswer = {
  space: string;
  path: string;
  line_start?: number;
  line_end?: number;
  total_size: number;
  encoding: "utf8" | "base64";
  content: string;
  truncated: boolean;
  note?: string;
};

export type MemoryRef = { space: string; path: string; lineStart?: number; lineEnd?: number };

/**
 * A memory ref names one span of one file in one Memory Space:
 * `<space>:<path>#L<start>-<end>`, the span optional. The space is a Memory
 * Space slug, which carries no colon; the path is relative to that space's
 * indexed root, exactly as a search hit gives it.
 */
export function formatMemoryRef(ref: MemoryRef): string {
  const span =
    ref.lineStart == null
      ? ""
      : ref.lineEnd == null || ref.lineEnd === ref.lineStart
        ? `#L${ref.lineStart}`
        : `#L${ref.lineStart}-${ref.lineEnd}`;
  return `${ref.space}:${ref.path}${span}`;
}

const MEMORY_REF_PATTERN = /^([^:\s/]+):([^#]+?)(?:#L(\d+)(?:-(\d+))?)?$/;

/** The ref's parts, or null when it is not a ref. Says nothing about whether it exists. */
export function parseMemoryRef(value: string): MemoryRef | null {
  const match = MEMORY_REF_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  const lineStart = match[3] != null ? Number(match[3]) : undefined;
  const lineEnd = match[4] != null ? Number(match[4]) : undefined;
  if (lineStart != null && (lineStart < 1 || (lineEnd != null && lineEnd < lineStart))) {
    return null;
  }
  return {
    space: match[1],
    path: match[2],
    ...(lineStart != null ? { lineStart } : {}),
    ...(lineEnd != null ? { lineEnd } : {}),
  };
}

const memorySearch = defineMcpTool({
  name: "memory_search",
  description:
    "Search what Player One knows: semantic search over Player One's Memory Spaces (its agents' and projects' memory). " +
    "Returns hits, best first, each with a `ref` to pass to memory_read for the full text. " +
    "Omit `space` to search every searchable Memory Space.",
  scope: "mcp.memory",
  methods: ["memory_systems.context_search"],
  inputSchema: {
    query: z.string().trim().min(1).describe("What to look for, in natural language (semantic, not keywords)."),
    space: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("A Memory Space slug, as a hit's `space` gives it, to search that space alone."),
    limit: z.number().int().min(1).max(20).optional().describe("Most hits to return (default 10)."),
  },
  async run(ctx, args) {
    const answer = await ctx.call<MemoryHitsAnswer>("memory_systems.context_search", {
      query: args.query,
      format: "hits",
      ...(args.space ? { slug: args.space } : {}),
      ...(args.limit ? { limit: args.limit } : {}),
    });
    const hits = (answer.hits ?? []).flatMap((hit) => {
      if (!hit.space || !hit.file_path) {
        return [];
      }
      const lines =
        hit.line_start == null
          ? undefined
          : hit.line_end == null || hit.line_end === hit.line_start
            ? `${hit.line_start}`
            : `${hit.line_start}-${hit.line_end}`;
      return [
        {
          ref: formatMemoryRef({
            space: hit.space,
            path: hit.file_path,
            lineStart: hit.line_start,
            lineEnd: hit.line_end,
          }),
          space: hit.space,
          path: hit.file_path,
          ...(lines ? { lines } : {}),
          ...(hit.score != null ? { score: hit.score } : {}),
          snippet: hit.snippet ?? "",
        },
      ];
    });
    const searched = answer.searched_spaces ?? [];
    const skipped = answer.skipped_spaces ?? [];
    const unsearched = answer.unsearched_spaces ?? [];

    const out: string[] = [];
    if (hits.length === 0) {
      const answered = searched.filter((space) => !unsearched.includes(space));
      if (answered.length > 0) {
        out.push(`No matches in ${answered.join(", ")}. Try different wording.`);
      } else if (unsearched.length === 0) {
        out.push("No Memory Space has a search index attached, so there is nothing to search.");
      }
    }
    hits.forEach((hit, index) => {
      const score = hit.score != null ? ` (score ${hit.score.toFixed(2)})` : "";
      out.push(`${index + 1}. ${hit.ref}${score}`, `   ${hit.snippet}`);
    });
    if (unsearched.length > 0) {
      out.push(
        `Not searched just now: ${unsearched.join(", ")}. Hits from them may be missing; retry shortly, or tell the operator if it persists.`,
      );
    }
    if (skipped.length > 0) {
      out.push(`Also searchable, not searched in this call: ${skipped.join(", ")}. Pass \`space\` to search one.`);
    }
    if (hits.length > 0) {
      out.push("Read a hit in full with memory_read(ref).");
    }
    return {
      text: out.join("\n"),
      structured: {
        hits,
        searched_spaces: searched,
        ...(skipped.length > 0 ? { skipped_spaces: skipped } : {}),
        ...(unsearched.length > 0 ? { unsearched_spaces: unsearched } : {}),
      },
    };
  },
});

const memoryRead = defineMcpTool({
  name: "memory_read",
  description:
    "Read the text a memory_search hit points at. Pass the hit's `ref` as it is (`<space>:<path>#L<start>-<end>`); " +
    "change or drop the `#L` range to read more or less of the file.",
  scope: "mcp.memory",
  methods: ["memory_systems.read_file"],
  inputSchema: {
    ref: z
      .string()
      .trim()
      .min(1)
      .describe("A memory ref from memory_search, e.g. `project-notes:decisions/pricing.md#L12-40`."),
  },
  async run(ctx, args) {
    const ref = parseMemoryRef(args.ref);
    if (!ref) {
      throw new McpToolError(
        "invalid_argument",
        `Not a memory ref: ${args.ref}. Pass a ref from memory_search, shaped <space>:<path>#L<start>-<end>.`,
      );
    }
    // `#L12` is line 12 alone, as in any source link, not "from line 12 on".
    const lines = ref.lineStart == null ? undefined : `${ref.lineStart}-${ref.lineEnd ?? ref.lineStart}`;
    const file = await ctx.call<MemoryFileAnswer>("memory_systems.read_file", {
      slug: ref.space,
      path: ref.path,
      ...(lines ? { lines } : {}),
    });
    const heading = formatMemoryRef({
      space: file.space,
      path: file.path,
      lineStart: file.line_start,
      lineEnd: file.line_end,
    });
    const body =
      file.encoding === "base64"
        ? `(binary file, ${file.total_size} bytes; not shown)`
        : file.content || (file.note ? `(${file.note})` : "(empty)");
    return {
      text: `${heading}\n\n${body}`,
      structured: {
        ref: heading,
        space: file.space,
        path: file.path,
        ...(file.line_start != null ? { line_start: file.line_start } : {}),
        ...(file.line_end != null ? { line_end: file.line_end } : {}),
        total_size: file.total_size,
        truncated: file.truncated,
        ...(file.note ? { note: file.note } : {}),
      },
    };
  },
});

export const MEMORY_TOOLS: readonly McpToolDefinition[] = [memorySearch, memoryRead];
