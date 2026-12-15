/**
 * Which memory space a caller names (Frank, 2026-11-20). The new ref is read
 * by the canon's grammar; the older forms stay accepted for ever:
 *
 * - `fold:<slug>` always means Fold Community (no fold spaces are in use yet):
 *   a Fold Community source by that slug first, then one of the instance's
 *   own spaces with that slug, else it names nothing;
 * - a Fold row id, `fold:<slug> <path>:<lines>`, the same with a file;
 * - `fold-source:<id>` and `manual-fold:<id>`, a source by its id;
 * - `<slug>:<path>#L<a>-<b>`, the MCP server's older memory ref;
 * - a registry id, or one of the instance's own spaces' slugs, bare.
 *
 * SAFETY. Resolving looks only at what this instance already holds: its own
 * spaces, the spaces connected from its accounts and its Fold sources. A ref
 * that names another instance, an account that is not here or a loopback or
 * link-local server resolves to nothing, and nothing is ever contacted
 * because of a ref (`resolve-ref.test.ts` pins it with a fetch that fails
 * the test).
 */

import { LEGACY_FOLD_TAG_PREFIX, legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import type { MemorySpaceRefServer } from "../canon/memory-space-ref-server.js";
import { memorySpaceRefServerOfUrl } from "../canon/memory-space-ref-server.js";
import { parseMemorySpaceRef, type MemorySpaceRef } from "../canon/memory-space-ref.js";
import type { ContextSource } from "../context-sources/service.js";
import { FOLD_CLOUD_ID } from "../memory-providers/fold-cloud/declares.js";
import { FOLD_COMMUNITY_ID } from "../memory-providers/fold-community/declares.js";
import { providerIdOfSource } from "../memory-providers/space-providers.js";
import { foldSourceTag } from "../search/sources/refs.js";
import { quoteWithoutControlCharacters } from "../shared/text/control-characters.js";
import { DEFAULT_REF_DEPS, instanceRefServer, type RefDeps } from "./ref.js";
import { resolveMemorySpace, type MemorySpace } from "./registry.js";
import type { SpaceSources } from "./space-sources.js";

/** A file inside the space a ref names. A legacy form's path is unjudged: the reader confines it. */
export type ResolvedFile = { path: string; judged: boolean; lines?: { start: number; end: number } };

export type RefTarget =
  | { kind: "space"; space: MemorySpace; sourceId: string | null }
  /** A plain Fold source, such as a code index, that is no memory space. */
  | { kind: "source"; source: ContextSource };

export type RefRefusalCode =
  | "not_a_memory_ref"
  | "memory_space_not_here"
  | "memory_space_elsewhere"
  | "memory_space_ambiguous";

export type RefResolution =
  | { ok: true; target: RefTarget; file?: ResolvedFile }
  | { ok: false; code: RefRefusalCode; message: string; next: string };

/** What a resolution reads: everything this instance holds, gathered once by the caller. */
export type RefFacts = {
  spaces: readonly MemorySpace[];
  sources: readonly ContextSource[];
  spaceSources: SpaceSources;
  /** The step a refusal points to, as the caller's surface names it, in lower case: "list the spaces with ...". */
  listStep: string;
  deps?: RefDeps;
};

const UUID_SPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sameServer(left: MemorySpaceRefServer, right: MemorySpaceRefServer): boolean {
  return left.host === right.host && left.port === right.port;
}

function refused(code: RefRefusalCode, message: string, next: string): RefResolution {
  return { ok: false, code, message, next: next.charAt(0).toUpperCase() + next.slice(1) };
}

function quoted(input: string): string {
  return quoteWithoutControlCharacters(input.length > 200 ? `${input.slice(0, 200)}…` : input);
}

function spaceTarget(space: MemorySpace, facts: RefFacts): RefTarget {
  return { kind: "space", space, sourceId: facts.spaceSources.sourceOf.get(space.id) ?? null };
}

/** A source as a target: the memory space it indexes, else the plain source it is. */
function sourceTarget(source: ContextSource, facts: RefFacts): RefTarget {
  const space = facts.spaceSources.spaceOf.get(source.id);
  return space ? spaceTarget(space, facts) : { kind: "source", source };
}

function fileOf(ref: MemorySpaceRef): ResolvedFile | undefined {
  return ref.file
    ? { path: ref.file.path, judged: true, ...(ref.file.lines ? { lines: ref.file.lines } : {}) }
    : undefined;
}

function resolveNewRef(input: string, ref: MemorySpaceRef, facts: RefFacts): RefResolution {
  const deps = facts.deps ?? DEFAULT_REF_DEPS;
  const notHere = (what: string) =>
    refused(
      "memory_space_not_here",
      `${quoted(input)} names ${what}, which this instance does not hold.`,
      facts.listStep,
    );
  if (ref.scheme === "fold-space") {
    const id = ref.spaceId.toLowerCase();
    const space = facts.spaces.find(
      (entry) => entry.kind !== "instance" && entry.provider === FOLD_CLOUD_ID && entry.spaceId.toLowerCase() === id,
    );
    return space ? { ok: true, target: spaceTarget(space, facts), file: fileOf(ref) } : notHere("a fold space");
  }
  if (ref.scheme === "arc") {
    const own = instanceRefServer(deps);
    if (!own) {
      return refused(
        "memory_space_not_here",
        `${quoted(input)} is an arc ref, and this instance has no public address, so no arc ref names its spaces.`,
        `Name the space by its slug, or ${facts.listStep}`,
      );
    }
    if (!sameServer(own, ref.server)) {
      return refused(
        "memory_space_elsewhere",
        `${quoted(input)} names a memory space of the Arc instance at ${ref.server.host}, not of this one; it was not looked up there.`,
        `Ask that instance for it, or ${facts.listStep}`,
      );
    }
    const isUuid = UUID_SPACE_ID.test(ref.spaceId);
    const space = facts.spaces.find(
      (entry) =>
        entry.kind === "instance" && (isUuid ? entry.id.toLowerCase() === ref.spaceId : entry.id === ref.spaceId),
    );
    return space ? { ok: true, target: spaceTarget(space, facts), file: fileOf(ref) } : notHere("a memory space");
  }
  // A Fold Community project: held here only through an account registered at that server.
  const id = ref.spaceId.toLowerCase();
  const space = facts.spaces.find((entry) => {
    if (entry.kind === "instance" || entry.provider !== FOLD_COMMUNITY_ID || entry.spaceId.toLowerCase() !== id) {
      return false;
    }
    const url = deps.accountUrl(entry.account);
    const server = url ? memorySpaceRefServerOfUrl(url) : null;
    return !!server?.ok && sameServer(server.value, ref.server);
  });
  return space
    ? { ok: true, target: spaceTarget(space, facts), file: fileOf(ref) }
    : notHere(`a project on the Fold Community server ${ref.server.host}`);
}

/** `fold:<slug>`: a Fold Community source with that tag, then an instance space with that slug. */
function resolveFoldTag(input: string, slug: string, facts: RefFacts): RefResolution {
  const tag = legacyFoldTag(slug);
  const tagged = facts.sources.filter(
    (source) =>
      source.type === "fold" &&
      providerIdOfSource(source) === FOLD_COMMUNITY_ID &&
      (source.id === tag || foldSourceTag(source) === tag),
  );
  // The source whose id is the tag wins, as `sources` has always read it.
  const source = tagged.find((entry) => entry.id === tag) ?? (tagged.length === 1 ? tagged[0] : undefined);
  if (source) {
    return { ok: true, target: sourceTarget(source, facts) };
  }
  if (tagged.length > 1) {
    return refused(
      "memory_space_ambiguous",
      `${quoted(input)} is the tag of ${tagged.length} Fold sources here, so it names none of them alone.`,
      `Name one by its id: ${tagged.map((entry) => entry.id).join(", ")}.`,
    );
  }
  const space = facts.spaces.find((entry) => entry.kind === "instance" && entry.slug === slug);
  return space
    ? { ok: true, target: spaceTarget(space, facts) }
    : refused(
        "memory_space_not_here",
        `No Fold source or memory space here is called ${quoted(input)}.`,
        facts.listStep,
      );
}

function resolveSourceId(input: string, id: string, facts: RefFacts): RefResolution {
  const source = facts.sources.find((entry) => entry.id === id);
  return source
    ? { ok: true, target: sourceTarget(source, facts) }
    : refused("memory_space_not_here", `No Fold source here has the id ${quoted(input)}.`, facts.listStep);
}

function linesOf(text: string | undefined): { start: number; end: number } | undefined {
  const match = text ? /^(\d+)(?:-(\d+))?$/.exec(text) : null;
  if (!match) {
    return undefined;
  }
  const start = Number(match[1]);
  return { start, end: match[2] ? Number(match[2]) : start };
}

export function resolveMemorySpaceRef(input: string, facts: RefFacts): RefResolution {
  const parsed = parseMemorySpaceRef(input);
  if (parsed.ok && parsed.form === "ref") {
    return resolveNewRef(input, parsed.ref, facts);
  }
  if (parsed.ok) {
    const legacy = parsed.legacy;
    switch (legacy.form) {
      case "fold-tag":
        return resolveFoldTag(input, legacy.slug, facts);
      case "fold-row": {
        const named = legacy.source.startsWith(LEGACY_FOLD_TAG_PREFIX)
          ? resolveFoldTag(input, legacy.source.slice(LEGACY_FOLD_TAG_PREFIX.length), facts)
          : resolveSourceId(input, legacy.source, facts);
        const lines = linesOf(legacy.lines);
        return named.ok
          ? { ...named, file: { path: legacy.unjudgedPath, judged: false, ...(lines ? { lines } : {}) } }
          : named;
      }
      case "fold-source-id":
      case "manual-fold-id":
        return resolveSourceId(input, legacy.id, facts);
      case "memory-ref": {
        const space = resolveMemorySpace(legacy.space, facts.spaces);
        if (!space) {
          return refused(
            "memory_space_not_here",
            `No memory space here is called ${quoted(legacy.space)}.`,
            facts.listStep,
          );
        }
        return {
          ok: true,
          target: spaceTarget(space, facts),
          file: {
            path: legacy.unjudgedPath,
            judged: false,
            ...(legacy.lineStart != null
              ? { lines: { start: legacy.lineStart, end: legacy.lineEnd ?? legacy.lineStart } }
              : {}),
          },
        };
      }
    }
  }
  // A registry id, or one of the instance's own spaces' slugs, named bare.
  const bare = resolveMemorySpace(input, facts.spaces);
  if (bare) {
    return { ok: true, target: spaceTarget(bare, facts) };
  }
  const source = facts.sources.find((entry) => entry.id === input.trim());
  if (source) {
    return { ok: true, target: sourceTarget(source, facts) };
  }
  const why = parsed.ok ? "" : ` (${parsed.error.message})`;
  return refused(
    parsed.ok ? "memory_space_not_here" : "not_a_memory_ref",
    `${quoted(input)} names no memory space here${why}.`,
    facts.listStep,
  );
}
