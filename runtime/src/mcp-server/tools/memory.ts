import { z } from "zod";
import { descriptionBesideSteps, isProviderDescription } from "../../memory-space-registry/describe.js";
import { REPOSITORY_MEMORY_NOTE } from "../../memory-space-registry/repository-save.js";
import { McpToolError, defineMcpTool, type McpToolContext, type McpToolDefinition } from "../tool-definition.js";
import { memorySearchShape } from "./search-shape.js";

/**
 * The operator key's memory tools (scope `mcp.memory`): `memory_search`,
 * `memory_read` and `memory_spaces`, each a thin call onto one runtime method,
 * so a harness reaches Fold only through Player One and never Fold's own admin
 * surface (private-repo/1p/plans/easy-mcp/PLAN.md, decision 1).
 *
 * `memory_search` is `context_search` itself on the operator's door (Frank,
 * 2026-11-20): one implementation with the harness session's `context_search`
 * (`search/harness-search.ts`), searching every memory space here, and with
 * `kinds: ["code"]` the code and document indexes too. Every answer names a
 * space and a file by its ref (`canon/memory-space-ref.ts`); the older forms
 * are taken as input and never printed beside it.
 */

/** One raw hit as `memory_systems.context_search` answers it. */
type MemoryHit = {
  ref?: string;
  space?: string;
  file_path?: string;
  line_start?: number;
  line_end?: number;
  score?: number;
  snippet?: string;
};

type SearchAnswer = { text?: string; hits?: MemoryHit[] };

type FileAnswer = {
  ref?: string;
  space?: string;
  path?: string;
  line_start?: number;
  line_end?: number;
  total_size?: number;
  encoding?: "utf8" | "base64";
  content: string;
  truncated?: boolean;
  note?: string;
};

type SpaceEntry = {
  id: string;
  kind: string;
  title: string;
  /** The one name every output gives it; null when it has none here. */
  ref: string | null;
  /** One of the instance's own spaces' slug, which names it where it has no ref. */
  slug?: string;
  description: string;
  /** Where the description came from (`memory-space-registry/describe.ts`). */
  descriptionFrom?: string;
  providerName: string;
  status: "live" | "connect-again";
  access: string;
  level: string | null;
  save: string;
  repository?: { owner: string; repo: string; branch?: string };
};

const memorySearch = defineMcpTool({
  name: "memory_search",
  description:
    'Search what Player One knows: its memory spaces (the instance\'s own, fold spaces, Fold Community projects and repository spaces), and with kinds: ["code"] its code and document indexes. ' +
    "With a `brief` the hits are ranked, each with its probability; without one, the unranked list with scores. " +
    "Name spaces in `sources` by ref (as memory_spaces or a hit gives it); without it, the spaces whose descriptions fit the query best are searched, and a repository space only when named. " +
    "Each hit has a `ref`: pass it to memory_read.",
  scope: "mcp.memory",
  methods: ["memory_systems.context_search"],
  inputSchema: memorySearchShape(),
  async run(ctx, args) {
    const answer = await ctx.call<SearchAnswer>("memory_systems.context_search", args);
    const hits = (answer.hits ?? []).flatMap((hit) =>
      hit.ref
        ? [
            {
              ref: hit.ref,
              ...(hit.space ? { space: hit.space } : {}),
              ...(hit.score != null ? { score: hit.score } : {}),
              snippet: hit.snippet ?? "",
            },
          ]
        : [],
    );
    const tail = hits.length > 0 ? "\nRead a hit in full with memory_read(ref)." : "";
    return {
      text: `${answer.text ?? ""}${tail}`,
      ...(answer.hits ? { structured: { hits } } : {}),
    };
  },
});

const memoryRead = defineMcpTool({
  name: "memory_read",
  description:
    "Read the file a memory_search hit points at. Pass the hit's `ref` as it is (`<space ref>/<path>#L<start>-<end>`); change or drop the `#L` span to read more or less. " +
    "A space's ref with `path` reads a file you know by name. Older refs (`<slug>:<path>#L12-40`, `fold:<slug> <path>:<lines>`) are read too.",
  scope: "mcp.memory",
  methods: ["memory_systems.read_file"],
  inputSchema: {
    ref: z.string().trim().min(1).describe("A hit's ref from memory_search, or a memory space's ref with `path`."),
    path: z.string().trim().min(1).optional().describe("A file inside the space, when `ref` names the space alone."),
    lines: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Lines to read, "120-160" or "120"; overrides the ref\'s own span.'),
  },
  async run(ctx, args) {
    const file = await ctx.call<FileAnswer>("memory_systems.read_file", {
      ref: args.ref,
      ...(args.path ? { path: args.path } : {}),
      ...(args.lines ? { lines: args.lines } : {}),
    });
    const heading = file.ref ?? args.ref;
    const body =
      file.encoding === "base64"
        ? `(binary file, ${file.total_size ?? 0} bytes; not shown)`
        : file.content || (file.note ? `(${file.note})` : "(empty)");
    return {
      // A provider's read already heads its text with the file's ref.
      text: body.startsWith(heading) ? body : `${heading}\n\n${body}`,
      structured: {
        ref: heading,
        ...(file.path ? { path: file.path } : {}),
        ...(file.line_start != null ? { line_start: file.line_start } : {}),
        ...(file.line_end != null ? { line_end: file.line_end } : {}),
        ...(file.total_size != null ? { total_size: file.total_size } : {}),
        truncated: file.truncated === true,
        ...(file.note ? { note: file.note } : {}),
      },
    };
  },
});

/** How a space is named: its ref, or where it has none here, the slug or id `sources` takes. */
function refLine(space: SpaceEntry): string {
  if (space.ref) {
    return `  ref: ${space.ref}`;
  }
  const name = space.slug ? `slug ${JSON.stringify(space.slug)}` : `id ${JSON.stringify(space.id)}`;
  return `  ref: none here; name it by its ${name}`;
}

function spaceLines(space: SpaceEntry): string[] {
  const where = space.repository
    ? ` · repository ${space.repository.owner}/${space.repository.repo}${space.repository.branch ? `@${space.repository.branch}` : ""}`
    : "";
  return [
    `- ${space.title} (${space.kind}, ${space.providerName}${space.level ? `, ${space.level}` : ""}${where})`,
    refLine(space),
    // A provider's description is an outside server's text, quoted as its own above the line that says how to save.
    ...(space.description ? [`  ${descriptionBesideSteps(space.description, isProviderDescription(space))}`] : []),
    `  access: ${space.access}. Save: ${space.save}`,
  ];
}

async function listSpaces(ctx: McpToolContext, ref: string | undefined) {
  if (ref) {
    const { space } = await ctx.call<{ space: SpaceEntry }>("memory_spaces.list", { ref });
    const lines = [...spaceLines(space), ...(space.kind === "repository" ? [REPOSITORY_MEMORY_NOTE] : [])];
    return { text: lines.join("\n"), structured: { space } };
  }
  const { spaces } = await ctx.call<{ spaces: SpaceEntry[] }>("memory_spaces.list", {});
  if (spaces.length === 0) {
    return { text: "No memory spaces here yet.", structured: { spaces } };
  }
  return {
    text: [
      `${spaces.length} memory spaces. Search them with memory_search; name one in sources by its ref.`,
      // How repository memory works, once, ahead of the spaces (`repository-save.ts`).
      ...(spaces.some((space) => space.kind === "repository") ? [REPOSITORY_MEMORY_NOTE] : []),
      ...spaces.flatMap(spaceLines),
    ].join("\n"),
    structured: { spaces },
  };
}

const memorySpaces = defineMcpTool({
  name: "memory_spaces",
  description:
    "List every memory space Player One holds, each with its title, kind, ref, what it holds, your access, the level held, and how to save to it. " +
    "With `ref`, the same for one space: a ref you were given, or an older name such as `fold:<slug>` or a slug.",
  scope: "mcp.memory",
  methods: ["memory_spaces.list"],
  inputSchema: {
    ref: z.string().trim().min(1).optional().describe("One space's ref, or an older name for it, to look up alone."),
  },
  async run(ctx, args) {
    try {
      return await listSpaces(ctx, args.ref);
    } catch (error) {
      if (error instanceof McpToolError) {
        throw error;
      }
      throw new McpToolError("unavailable", "The memory spaces could not be listed. Try again shortly.");
    }
  },
});

export const MEMORY_TOOLS: readonly McpToolDefinition[] = [memorySearch, memoryRead, memorySpaces];
