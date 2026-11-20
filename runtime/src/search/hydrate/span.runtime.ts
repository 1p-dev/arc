/**
 * The I/O half of reading a note's span (span.ts): which roots a local read
 * may stay inside, the Fold client a Fold-only read goes through, the Memory
 * Space provenance for the header, and the file tools' policy a local file
 * meets once opened. Every answer is the read action's own
 * (context-search-read.ts): a source is reached only when a search from this
 * chat could reach it (`resolveReadableFoldSource`,
 * `chatSearchableFoldSources`), with the chat's project as the tool reads it.
 *
 * One reader per search: lookups are made once and kept for that search.
 */

import { legacyFoldTag } from "../../canon/memory-space-ref-legacy.js";
import { getMemorySystemProvenanceByFoldSlug } from "../../context-sources/service.js";
import {
  AgentProtectedPathError,
  dropKeptAgentProtectedPathPolicy,
  keptAgentProtectedPathPolicy,
} from "../../infra/agent-protected-path.js";
import { providerFor } from "../../memory-providers/registry.js";
import { getSessionProjectId } from "../../projects/store.js";
import type { Candidate } from "../context-search-candidates.js";
import { chatSearchableFoldSources, resolveReadableFoldSource } from "../context-search-fanout.js";
import type { ReadSpan } from "../context-search-hydrated.js";
import { memorySpaceLabel, readCandidateSpan, type SpaceProvenance, type SpanReadDeps } from "./span.js";

export type SpanReaderContext = { agentId: string; sessionKey?: string };

type Readable = ReturnType<typeof resolveReadableFoldSource>;

export function createSpanReader(ctx: SpanReaderContext): (candidate: Candidate) => Promise<ReadSpan | null> {
  let projectId: string | undefined;
  let projectRead = false;
  const project = (): string | undefined => {
    if (!projectRead) {
      projectRead = true;
      try {
        projectId = ctx.sessionKey ? getSessionProjectId(ctx.sessionKey) : undefined;
      } catch {
        projectId = undefined;
      }
    }
    return projectId;
  };

  const readable = new Map<string, Readable>();
  const readableSource = (ref: string): Readable => {
    if (!readable.has(ref)) {
      try {
        readable.set(ref, resolveReadableFoldSource(ctx.agentId, ref, project()));
      } catch {
        readable.set(ref, null);
      }
    }
    return readable.get(ref) ?? null;
  };

  let reachableRoots: string[] | undefined;
  const reachable = (): string[] => {
    if (!reachableRoots) {
      try {
        reachableRoots = [...chatSearchableFoldSources(ctx.agentId, project()).roots.values()].flatMap((location) =>
          location.kind === "local" ? [location.path] : [],
        );
      } catch {
        reachableRoots = [];
      }
    }
    return reachableRoots;
  };

  let provenance: ReadonlyMap<string, SpaceProvenance> | undefined;

  const deps: SpanReadDeps = {
    // A Fold hit stays inside its own source's root; a full-text workspace
    // file inside any local root a search from this chat reaches.
    localRoots: (candidate) => {
      if (candidate.foldSlug) {
        const root = readableSource(legacyFoldTag(candidate.foldSlug))?.root;
        return root?.kind === "local" ? [root.path] : [];
      }
      return reachable();
    },
    readFoldFile: async (ref, relativePath) => {
      const source = readableSource(ref)?.source;
      if (!source) {
        return null;
      }
      const opened = await providerFor(source).open(source);
      if ("unavailable" in opened) {
        return null;
      }
      try {
        return await opened.backend.readFile(relativePath);
      } catch {
        return null;
      }
    },
    spaceOf: (candidate) => {
      provenance ??= getMemorySystemProvenanceByFoldSlug();
      return memorySpaceLabel(candidate, provenance, ctx.agentId);
    },
    // What the read tool may not read, a span never inlines. A fault that is
    // not a refusal rebuilds the kept policy on its next use, as sharing does.
    assertReadable: async (realPath) => {
      try {
        await keptAgentProtectedPathPolicy().assertPath({ path: realPath, operation: "read" });
      } catch (error) {
        if (!(error instanceof AgentProtectedPathError)) {
          dropKeptAgentProtectedPathPolicy();
        }
        throw error;
      }
    },
  };
  return (candidate) => readCandidateSpan(candidate, deps);
}
