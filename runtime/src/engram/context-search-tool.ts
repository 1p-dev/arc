import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  requireActiveNativeEngramTarget,
  type EngramToolCaller,
  type NativeEngramTargetDependencies,
} from "./active-target.js";

function error(message: string) {
  return {
    content: [{ type: "text" as const, text: `fold_search: error | ${message}` }],
    details: { error: message },
  };
}

/** Fold-only search for the active Memory Space, with explicit read-only
 * cross-reference to another registered Memory Space. */
export function createEngramFoldSearchTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "fold_search",
    label: "Search Memory Space with Fold",
    description:
      "Run Fold semantic search against the active Memory Space by default. For ordinary admitted material, read it as the working summary, derive distinct durable subjects and likely future recall cues, then make this the first discovery tool and omit memory_space. Cover every distinct subject; related notes may share a search. Use memory_space only for deliberate read-only cross-reference. Only intact large-source deposits are exempt.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Natural-language semantic Fold query." },
        query2: {
          type: "string",
          description: "Optional genuinely different second search angle.",
        },
        memory_space: {
          type: "string",
          description:
            "Registered Memory Space slug for a deliberate read-only cross-reference. Omit for the active target.",
        },
        limit: { type: "number", description: "Maximum results. Default 5." },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as Record<string, unknown>;
      let release: (() => Promise<void>) | undefined;
      try {
        signal?.throwIfAborted();
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          throw new Error("query_required");
        }
        const active = await requireActiveNativeEngramTarget(caller, dependencies);
        release = active.release;
        await active.assertActive();

        const requestedSlug = typeof params.memory_space === "string" ? params.memory_space.trim() : "";
        const selectedId = requestedSlug
          ? (await active.provider.listSpaces()).find((space) => space.slug === requestedSlug)?.id
          : active.snapshot.id;
        if (!selectedId) {
          throw new Error(`Memory Space not found: ${requestedSlug}`);
        }
        const selector = { id: selectedId } as const;
        const limit =
          typeof params.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.min(20, Math.floor(params.limit)))
            : 5;
        const result = await active.provider.searchContext(selector, {
          query,
          ...(typeof params.query2 === "string" && params.query2.trim() ? { query2: params.query2.trim() } : {}),
          limit,
        });
        await active.assertActive();
        return {
          content: [{ type: "text" as const, text: result.text }],
          details: result,
        };
      } catch (cause) {
        return error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        await release?.();
      }
    },
  };
}
