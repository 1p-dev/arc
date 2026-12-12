/**
 * The one search a harness runs, on either of its doors (Frank, 2026-11-20):
 *
 * - a harness session's `context_search` (`mcp-server/tools/session-search.ts`),
 *   as the starter's agent, under that agent's source policy (D-4c33c7141a18:
 *   it "can search what its agent can search");
 * - the operator key's `memory_search` and the Memories page's Search tab,
 *   through `memory_systems.context_search`: every memory space here, and with
 *   `kinds: ["code"]` the plain Fold sources, Fold alone (no chats, no
 *   catalogues), the spaces chosen by how well their descriptions fit the
 *   query when the call names none (`space-fit.runtime.ts`).
 *
 * Both are `context_search` itself, cut down the same way: pointers only
 * (`attach: []`, forced: hydration attaches skills and tools to an agent
 * turn, and a harness takes neither), no `publicChats`, no defaults actions,
 * `raw` and the ranked brief kept. Only the reach, and what the operator's
 * door leaves out, differ.
 */

import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { LEGACY_FOLD_TAG_PREFIX } from "../canon/memory-space-ref-legacy.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { listSources, type ContextSource } from "../context-sources/service.js";
import { listMemorySpaces } from "../memory-space-registry/registry.js";
import { resolveMemorySpaceRef } from "../memory-space-registry/resolve-ref.js";
import {
  attachSearchIndexStep,
  CONNECT_AGAIN_FOR_SEARCH_STEP,
  stepSentence,
} from "../memory-space-registry/search-index-step.js";
import { memorySpaceSources } from "../memory-space-registry/space-sources.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { PUBLIC_CHATS_PARAM } from "../sessions/public-chat-param.js";
import type { ContextSearchParams } from "./context-search-shared.js";
import { createContextSearchTool, handleSearchWithHits, type ContextSearchHit } from "./context-search.js";
import { operatorCandidates, type SearchKind } from "./sources/operator-reach.js";
import { spaceRefsBySlug } from "./sources/space-refs.js";
import type { ContextSearchCallerPolicy } from "./sources/types.js";
import { orderSpacesByFit } from "./space-fit.runtime.js";
import { fileRefOf } from "./space-ref-ids.js";

/** Who is searching, and through which door. */
export type HarnessSearchSurface =
  | { kind: "session"; agentId: string; sessionKey: string; config?: PlayerOneConfig }
  | {
      kind: "operator";
      kinds: readonly SearchKind[];
      /** The instance's own spaces alone: nothing searched leaves the instance (the voice look-up). */
      instanceOnly?: boolean;
    };

/** A refusal a harness reads: a stable code and one sentence with the next step. */
export class HarnessSearchRefusal extends Error {
  constructor(
    readonly code: "invalid_argument" | "memory_space_not_indexed",
    message: string,
  ) {
    super(message);
    this.name = "HarnessSearchRefusal";
  }
}

/**
 * The agent tool's arguments no harness sends: the defaults actions' ids, public
 * chats, hydration-only knobs (`attach`, `budget`, `refresh`, no-ops when
 * `attach: []` is forced), and Forge-only matching knobs (`verbose`, `relaxed`).
 */
export const HARNESS_FIELDS_LEFT_OUT: ReadonlySet<string> = new Set([
  "sourceIds",
  PUBLIC_CHATS_PARAM,
  "attach",
  "budget",
  "refresh",
  "verbose",
  "relaxed",
]);

/** What the operator's door also leaves out: the catalogues' and the raw-only knobs, `repos`, and every action. */
export const OPERATOR_FIELDS_LEFT_OUT: ReadonlySet<string> = new Set([
  ...HARNESS_FIELDS_LEFT_OUT,
  "repos",
  "keywords",
  "providers",
  "types",
  "detail",
  "timeout",
  "action",
  "source",
  "path",
  "lines",
]);

/** The read-only actions a harness session may send: anything else changes the project's search defaults. */
export const HARNESS_SEARCH_ACTION = "search";
export const HARNESS_READ_ACTION = "read";
export const HARNESS_NAMED_SOURCES_ACTION = "named_sources";
export const HARNESS_SESSION_ACTIONS = [
  HARNESS_SEARCH_ACTION,
  HARNESS_READ_ACTION,
  HARNESS_NAMED_SOURCES_ACTION,
] as const;

/** Every source but Fold off: the operator's door searches memory and code indexes, never chats or catalogues. */
const FOLD_ONLY: NonNullable<ContextSearchParams["providers"]> = {
  fts5: 0,
  skills: 0,
  flows: 0,
  triggers: 0,
  tools: 0,
  forge_templates: 0,
  agents: 0,
};

/** One raw hit on the operator's door, named by its ref. */
export type OperatorHit = ContextSearchHit & {
  /** The file's ref (`<space ref>/<path>#L<a>-<b>`), or for a code index its row id (`fold:<slug> <path>:<lines>`). */
  ref: string;
  /** The space's ref, or the code index's tag. */
  space: string;
};

export type HarnessSearchResult = {
  text: string;
  hits?: OperatorHit[];
  /** With the hits: every source and memory space not searched, and why, in one line; absent when all were. */
  notSearched?: string;
};

/** The agent tool's answer as text: a string on every pointer-only path, and its text part otherwise. */
function textOf(answer: unknown): string {
  if (typeof answer === "string") {
    return answer;
  }
  const content = (answer as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
  return content?.find((part) => part.type === "text")?.text ?? "";
}

function withoutFields(args: Record<string, unknown>, left: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([name]) => !left.has(name)));
}

/** A hit's ref and its space's, from the `fold:<slug>` tag its row carries. */
function operatorHit(hit: ContextSearchHit, refs: ReadonlyMap<string, string>): OperatorHit {
  const tag = hit.provider.split("+").find((part) => part.startsWith(LEGACY_FOLD_TAG_PREFIX)) ?? hit.provider;
  const slug = tag.slice(LEGACY_FOLD_TAG_PREFIX.length);
  const spaceRef = refs.get(slug);
  const lines =
    hit.line_start == null
      ? undefined
      : hit.line_end == null || hit.line_end === hit.line_start
        ? `${hit.line_start}`
        : `${hit.line_start}-${hit.line_end}`;
  const fileRef = spaceRef && hit.file_path ? fileRefOf(spaceRef, hit.file_path, lines) : null;
  return {
    ...hit,
    space: spaceRef ?? tag,
    ref: fileRef ?? (hit.file_path ? `${tag} ${hit.file_path}${lines ? `:${lines}` : ""}` : (spaceRef ?? tag)),
  };
}

/**
 * A named space that has no search index here is refused, with the step that
 * gives it one, rather than read as "matched nothing".
 */
function refuseUnindexed(names: readonly string[], registered: ContextSource[]): void {
  const spaces = listMemorySpaces();
  const facts = {
    spaces,
    sources: registered,
    spaceSources: memorySpaceSources(spaces, registered),
    listStep: "list the memory spaces with memory_spaces",
  };
  for (const name of names) {
    const resolved = typeof name === "string" ? resolveMemorySpaceRef(name, facts) : null;
    if (resolved?.ok && resolved.target.kind === "space" && !resolved.target.sourceId) {
      const space = resolved.target.space;
      throw new HarnessSearchRefusal(
        "memory_space_not_indexed",
        `${JSON.stringify(name.slice(0, 200))} names ${space.kind === "instance" ? space.slug : space.title}, which has no search index here, so nothing was searched. ${stepSentence(
          space.kind === "instance" ? attachSearchIndexStep(space.slug) : CONNECT_AGAIN_FOR_SEARCH_STEP,
        )}`,
      );
    }
  }
}

async function runOperatorSearch(
  surface: Extract<HarnessSearchSurface, { kind: "operator" }>,
  args: Record<string, unknown>,
): Promise<HarnessSearchResult> {
  const { kinds } = surface;
  const instanceOnly = surface.instanceOnly === true;
  if (args.action !== undefined) {
    throw new HarnessSearchRefusal(
      "invalid_argument",
      "memory_search only searches; read a hit with memory_read(ref).",
    );
  }
  const params = {
    ...withoutFields(args, OPERATOR_FIELDS_LEFT_OUT),
    attach: [],
    providers: FOLD_ONLY,
  } as Record<string, unknown> & ContextSearchParams;
  if (typeof params.query !== "string" || !params.query.trim()) {
    throw new HarnessSearchRefusal(
      "invalid_argument",
      "memory_search needs `query`: what to look for, in natural language. Nothing was searched.",
    );
  }
  // Without a brief there is nothing to rank against, so the answer is the
  // unranked list, as this door always gave, rather than a refused call.
  const brief = typeof params.brief === "string" ? params.brief.trim() : "";
  if (!brief) {
    params.raw = true;
  }
  const registered = listSources();
  const named = Array.isArray(params.sources) && params.sources.length > 0;
  if (named) {
    refuseUnindexed(params.sources ?? [], registered);
  }
  const query = [params.query, params.query2].filter((part) => typeof part === "string" && part.trim()).join(" ");
  const order =
    named || !query
      ? undefined
      : await orderSpacesByFit(
          query,
          operatorCandidates(kinds, registered, { instanceOnly }).filter((candidate) => !candidate.namedOnly),
        );
  const callerPolicy: ContextSearchCallerPolicy = {
    kind: "operator",
    kinds,
    ...(order ? { order } : {}),
    ...(instanceOnly ? { instanceOnly } : {}),
  };
  if (params.raw === true) {
    const { text, hits, notSearched } = await handleSearchWithHits(
      DEFAULT_AGENT_ID,
      params,
      undefined,
      undefined,
      callerPolicy,
    );
    const refs = spaceRefsBySlug(registered);
    return { text, hits: hits.map((hit) => operatorHit(hit, refs)), ...(notSearched ? { notSearched } : {}) };
  }
  const tool = createContextSearchTool(DEFAULT_AGENT_ID, undefined, undefined, {
    config: loadConfig(),
    senderIsOwner: false,
    callerPolicy,
  });
  return { text: textOf(await tool.execute("", params)) };
}

async function runSessionSearch(
  surface: Extract<HarnessSearchSurface, { kind: "session" }>,
  args: Record<string, unknown>,
): Promise<HarnessSearchResult> {
  // The schema already holds these out; refused here too, so no path past it reaches the agent tool.
  if (
    args.action !== undefined &&
    args.action !== HARNESS_SEARCH_ACTION &&
    args.action !== HARNESS_READ_ACTION &&
    args.action !== HARNESS_NAMED_SOURCES_ACTION
  ) {
    throw new HarnessSearchRefusal(
      "invalid_argument",
      'Only actions "search", "read" and "named_sources" are open here: the other actions change the project\'s search defaults. Nothing was changed.',
    );
  }
  if (args[PUBLIC_CHATS_PARAM] !== undefined) {
    throw new HarnessSearchRefusal("invalid_argument", `${PUBLIC_CHATS_PARAM} is not open to a harness.`);
  }
  const params = { ...withoutFields(args, HARNESS_FIELDS_LEFT_OUT), attach: [] };
  const config = surface.config ?? loadConfig();
  const tool = createContextSearchTool(
    surface.agentId,
    resolveAgentWorkspaceDir(config, surface.agentId),
    surface.sessionKey,
    { config, senderIsOwner: false },
  );
  return { text: textOf(await tool.execute("", params)) };
}

export async function runHarnessSearch(
  surface: HarnessSearchSurface,
  args: Record<string, unknown>,
): Promise<HarnessSearchResult> {
  return surface.kind === "operator" ? runOperatorSearch(surface, args) : runSessionSearch(surface, args);
}
