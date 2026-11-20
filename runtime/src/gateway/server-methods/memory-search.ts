/**
 * The operator's memory search, read and list (Frank, 2026-11-20): the
 * runtime methods the MCP server's `memory_search`, `memory_read` and
 * `memory_spaces` call, and the Memories page's Search tab.
 *
 * - `memory_systems.context_search` is `context_search` itself on the
 *   operator's door (`search/harness-search.ts`): every memory space here,
 *   and with `kinds: ["code"]` the plain Fold sources, Fold alone.
 * - `memory_systems.read_file` reads one file by ref (any memory space, and
 *   any older form) or, as before, by slug and path.
 * - `memory_spaces.list` lists every memory space, or looks one up by ref.
 *
 * A ref is resolved against what this instance holds only
 * (`memory-space-registry/resolve-ref.ts`): nothing is ever contacted
 * because of a ref a caller sends. Every refusal carries a stable code, one
 * sentence of what was tried and the next step with a concrete value.
 */

import { listSources } from "../../context-sources/service.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { getMemorySystem } from "../../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { refreshStaleDescriptions } from "../../memory-space-registry/describe-stale.js";
import { listMemorySpaceEntries, memorySpaceEntry } from "../../memory-space-registry/listing.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { resolveMemorySpaceRef, type RefFacts } from "../../memory-space-registry/resolve-ref.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import { isSearchKind, type SearchKind } from "../../search/sources/operator-reach.js";
import { quoteWithoutControlCharacters } from "../../shared/text/control-characters.js";
import type { GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("memory-systems");

/** The step every refusal of a name points to, on the operator's door. */
const LIST_STEP = "list the memory spaces with memory_spaces and pass one's `ref`.";

type Refusal = { error: string; message: string; next?: string };

function refusal(error: string, message: string, next?: string): Refusal {
  return { error, message: next ? `${message} ${next}` : message, ...(next ? { next } : {}) };
}

/** A caller's input as a refusal quotes it: cut, in quotes, with what hides or reorders text escaped. */
function quoted(value: string, max = 200): string {
  return quoteWithoutControlCharacters(value.length > max ? `${value.slice(0, max)}…` : value);
}

function refFacts(): RefFacts {
  const spaces = listMemorySpaces();
  const sources = listSources();
  return { spaces, sources, spaceSources: memorySpaceSources(spaces, sources), listStep: LIST_STEP };
}

/** `kinds` as a call gives it: absent is memory alone; anything else must be a list of known kinds. */
function readKinds(value: unknown): { ok: true; kinds: SearchKind[] } | { ok: false; refusal: Refusal } {
  if (value === undefined) {
    return { ok: true, kinds: ["memory"] };
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every(isSearchKind)) {
    return {
      ok: false,
      refusal: refusal(
        "invalid_argument",
        `kinds must be a list of "memory" and "code" (got ${quoted(JSON.stringify(value) ?? typeof value, 80)}).`,
        'Send kinds: ["memory"] or ["memory", "code"].',
      ),
    };
  }
  return { ok: true, kinds: [...new Set(value)] };
}

/** The search arguments a call may carry onto the operator's door; `slug` is the page's older single-space call. */
const SEARCH_ARGS = ["query", "query2", "brief", "raw", "sources", "limit", "after", "before"] as const;

export const memorySearchHandlers: GatewayRequestHandlers = {
  "memory_systems.context_search": async ({ params, respond }) => {
    const p = params;
    const kinds = readKinds(p.kinds);
    if (!kinds.ok) {
      respond(false, kinds.refusal);
      return;
    }
    const args: Record<string, unknown> = Object.fromEntries(
      SEARCH_ARGS.flatMap((name) => (p[name] === undefined ? [] : [[name, p[name]]])),
    );
    if (typeof p.slug === "string" && p.slug.trim()) {
      args.sources = [p.slug.trim()];
    }
    const hitsOnly = p.format === "hits";
    if (hitsOnly) {
      args.raw = true;
    }
    try {
      const { HarnessSearchRefusal, runHarnessSearch } = await import("../../search/harness-search.js");
      let result;
      try {
        // `reach: "instance"` keeps the search to the instance's own spaces, so
        // nothing searched leaves it: the voice look-up's call.
        result = await runHarnessSearch(
          { kind: "operator", kinds: kinds.kinds, ...(p.reach === "instance" ? { instanceOnly: true } : {}) },
          args,
        );
      } catch (error) {
        if (error instanceof HarnessSearchRefusal) {
          respond(false, refusal(error.code, error.message));
          return;
        }
        throw error;
      }
      respond(true, {
        ok: true,
        ...(hitsOnly ? {} : { text: result.text }),
        ...(result.hits ? { hits: result.hits } : {}),
        // The text says what was not searched; the hits alone say it here, so
        // an empty list never reads as "matched nothing" when nothing was asked.
        ...(hitsOnly && result.notSearched ? { not_searched: result.notSearched } : {}),
        ...(await indexedRootOfOne(args.sources)),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "context_search failed";
      log.warn(`evt=memory-search-failed reason=${err instanceof Error ? err.name : "failed"}`);
      respond(false, refusal("unavailable", `The search could not run: ${message}`, "Try again shortly."));
    }
  },

  // One file in a memory space, by ref, or by slug and path as before. An
  // instance space's file is read from its folder through the jail boundary
  // (`readFileUnderRoot`); any other space's through its provider, as the
  // read action reads it.
  "memory_systems.read_file": async ({ params, respond }) => {
    const p = params;
    const ref = typeof p.ref === "string" ? p.ref.trim() : "";
    const lines = p.lines;
    if (lines !== undefined && (typeof lines !== "string" || !lines.trim())) {
      respond(false, refusal("invalid_argument", 'lines must look like "120-160" or "120".'));
      return;
    }
    try {
      if (!ref) {
        await readInstanceFile(p.slug, p.path, lines, respond);
        return;
      }
      const resolved = resolveMemorySpaceRef(ref, refFacts());
      if (!resolved.ok) {
        respond(false, refusal(resolved.code, resolved.message, resolved.next));
        return;
      }
      const path = typeof p.path === "string" && p.path.trim() ? p.path.trim() : resolved.file?.path;
      const span =
        typeof lines === "string"
          ? lines
          : resolved.file?.lines
            ? `${resolved.file.lines.start}-${resolved.file.lines.end}`
            : undefined;
      if (!path) {
        respond(
          false,
          refusal(
            "invalid_argument",
            `${quoted(ref, 200)} names a space, not a file in it.`,
            "Pass a hit's ref, which names the file, or add `path`.",
          ),
        );
        return;
      }
      const { target } = resolved;
      if (target.kind === "space" && target.space.kind === "instance") {
        await readInstanceFile(target.space.slug, path, span, respond);
        return;
      }
      const kinds: SearchKind[] = target.kind === "space" ? ["memory"] : ["code"];
      const sourceId = target.kind === "space" ? target.sourceId : target.source.id;
      if (!sourceId) {
        respond(false, refusal("unavailable", `${quoted(ref, 200)} has no index here to read from.`, LIST_STEP));
        return;
      }
      const { handleFoldRead } = await import("../../search/context-search-read.js");
      const text = await handleFoldRead(
        "main",
        undefined,
        { source: sourceId, path, ...(span ? { lines: span } : {}) },
        { kind: "operator", kinds },
      );
      const failed = /^context_search: error \| /.exec(text);
      if (failed) {
        respond(false, refusal("not_found", text.slice(failed[0].length)));
        return;
      }
      respond(true, {
        ok: true,
        ref,
        path,
        content: text,
        encoding: "utf8",
        truncated: false,
        total_size: text.length,
      });
    } catch (err) {
      respond(false, refusal("unavailable", err instanceof Error ? err.message : "read_file failed"));
    }
  },

  // Every memory space, or the one a ref names (`memory_spaces` on /mcp).
  // Listing first refreshes the descriptions of connected spaces not read
  // lately, through their accounts, so what a harness chooses by is current.
  "memory_spaces.list": async ({ params, respond }) => {
    const p = params;
    const ref = typeof p.ref === "string" ? p.ref.trim() : "";
    try {
      await refreshStaleDescriptions();
      if (!ref) {
        respond(true, { ok: true, spaces: listMemorySpaceEntries() });
        return;
      }
      const resolved = resolveMemorySpaceRef(ref, refFacts());
      if (!resolved.ok) {
        const waiting = listMemorySpaceEntries().find((entry) => entry.status === "connect-again" && entry.id === ref);
        respond(
          waiting !== undefined,
          waiting ? { ok: true, space: waiting } : refusal(resolved.code, resolved.message, resolved.next),
        );
        return;
      }
      if (resolved.target.kind === "source") {
        const source = resolved.target.source;
        respond(
          false,
          refusal(
            "not_a_memory_space",
            `${quoted(ref, 200)} is the Fold source ${source.id}, a code or document index, not a memory space.`,
            'Search it with memory_search({ query, kinds: ["code"], sources: [' + JSON.stringify(source.id) + "] }).",
          ),
        );
        return;
      }
      respond(true, { ok: true, space: memorySpaceEntry(resolved.target.space) });
    } catch (err) {
      respond(false, refusal("unavailable", err instanceof Error ? err.message : "memory_spaces.list failed"));
    }
  },
};

/** The indexed root of the one instance space a call names, for the page's links; nothing for any other call. */
async function indexedRootOfOne(sources: unknown): Promise<{ indexed_root?: string | null }> {
  if (!Array.isArray(sources) || sources.length !== 1 || typeof sources[0] !== "string") {
    return {};
  }
  const resolved = resolveMemorySpaceRef(sources[0], refFacts());
  if (!resolved.ok || resolved.target.kind !== "space" || resolved.target.space.kind !== "instance") {
    return {};
  }
  try {
    const { indexedRootForSystem } = await import("../../knowledge/sandbox-memory-search.js");
    return { indexed_root: indexedRootForSystem(resolved.target.space.system) };
  } catch {
    // Links degrade; the hits still work.
    return { indexed_root: null };
  }
}

/**
 * One file under an instance Memory Space's indexed root, by the path and
 * line range a hit gives. The path goes through the jail boundary the sandbox
 * read uses (`readFileUnderRoot`), so `..`, an absolute path and a symlink out
 * of the root all answer "not found". A model reads the text, so it is
 * clipped through truncateForModel.
 */
async function readInstanceFile(
  slugInput: unknown,
  pathInput: unknown,
  lines: unknown,
  respond: (ok: boolean, payload: unknown) => void,
): Promise<void> {
  const slug = typeof slugInput === "string" ? slugInput.trim() : "";
  const relPath = typeof pathInput === "string" ? pathInput.trim() : "";
  if (!slug) {
    respond(
      false,
      refusal("invalid_argument", "ref is required: a hit's ref, or a memory space's ref with `path`.", LIST_STEP),
    );
    return;
  }
  if (!relPath) {
    respond(
      false,
      refusal("invalid_argument", "path is required: a file path relative to the memory space, as a hit gives it."),
    );
    return;
  }
  const row = getMemorySystem(slug);
  if (!row) {
    respond(false, refusal("not_found", `No memory space here is called ${quoted(slug, 80)}.`, LIST_STEP));
    return;
  }
  const { DEFAULT_WINDOW_BYTES, MAX_OVERRIDE_WINDOW_BYTES, indexedRootForSystem, readFileUnderRoot } =
    await import("../../knowledge/sandbox-memory-search.js");
  // The whole span asked for in one read, up to the hard ceiling, so the
  // clip below is the one cut and can say how long the original was.
  const read = await readFileUnderRoot(
    indexedRootForSystem(row),
    relPath,
    typeof lines === "string" ? { lines, allow_large: true } : { length: MAX_OVERRIDE_WINDOW_BYTES, allow_large: true },
  );
  if (!read.ok) {
    if (read.error === "bad_lines" || read.error === "bad_params") {
      respond(false, refusal("invalid_argument", read.message));
    } else if (read.error === "root_missing") {
      respond(
        false,
        refusal(
          "unavailable",
          `Memory space "${row.slug}" has no files where its index expects them.`,
          "Tell the operator.",
        ),
      );
    } else {
      // Every other refusal is a path that is not a readable file under this
      // space's root, one that escapes it included, and they all answer alike
      // so nothing is confirmed about what lies outside.
      respond(
        false,
        refusal(
          "not_found",
          `No such file in memory space "${row.slug}": ${quoted(relPath, 200)}.`,
          "Pass a hit's ref as memory_search gave it.",
        ),
      );
    }
    return;
  }
  const { file } = read;
  const content = truncateForModel(file.content, DEFAULT_WINDOW_BYTES, {
    what: "excerpt",
    howToGetTheRest: "Ask for a narrower line range to read the rest.",
  });
  // Without an end line the caller asked for the rest of the file, so a
  // window that stops before the end is a cut too.
  const windowStopsShort = "trimmed" in file && file.trimmed && file.line_end == null;
  const space = listMemorySpaces().find((entry) => entry.kind === "instance" && entry.slug === row.slug);
  const fileLines =
    file.line_start != null ? { start: file.line_start, end: file.line_end ?? file.line_start } : undefined;
  const ref = space ? memorySpaceRef(space, { path: file.path, ...(fileLines ? { lines: fileLines } : {}) }) : null;
  respond(true, {
    ok: true,
    ...(ref ? { ref } : {}),
    space: row.slug,
    path: file.path,
    ...(file.line_start != null ? { line_start: file.line_start } : {}),
    ...(file.line_end != null ? { line_end: file.line_end } : {}),
    total_size: file.total_size,
    encoding: "encoding" in file ? file.encoding : "utf8",
    content,
    truncated: content !== file.content || read.spanCut || windowStopsShort,
    ...(file.note ? { note: file.note } : {}),
  });
}
