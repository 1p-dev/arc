import { Type } from "@sinclair/typebox";
import { jsonResult, readNumberParam, readStringParam } from "player-one/plugin-sdk/agent-runtime";
import type { PlayerOneConfig } from "player-one/plugin-sdk/plugin-entry";
import { resolveWebToolConnection } from "player-one/plugin-sdk/provider-web-search";
import { runTavilyExtract } from "./tavily-client.js";

function optionalStringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
  return Type.Optional(
    Type.Unsafe<T[number]>({
      type: "string",
      enum: [...values],
      ...options,
    }),
  );
}

const TavilyExtractToolSchema = Type.Object(
  {
    urls: Type.Array(Type.String(), {
      description: "One or more URLs to extract content from (max 20).",
      minItems: 1,
      maxItems: 20,
    }),
    query: Type.Optional(
      Type.String({
        description: "Rerank extracted chunks by relevance to this query.",
      }),
    ),
    extract_depth: optionalStringEnum(["basic", "advanced"] as const, {
      description: '"basic" (default) or "advanced" (for JS-heavy pages).',
    }),
    chunks_per_source: Type.Optional(
      Type.Number({
        description: "Chunks per URL (1-5, requires query).",
        minimum: 1,
        maximum: 5,
      }),
    ),
    include_images: Type.Optional(
      Type.Boolean({
        description: "Include image URLs in extraction results.",
      }),
    ),
  },
  { additionalProperties: false },
);

/** The tool runs on the Tavily connection, read when it runs; not connected, it answers why. */
export function createTavilyExtractTool(ctx: { config?: PlayerOneConfig }) {
  return {
    name: "tavily_extract",
    label: "Tavily Extract",
    description:
      "Extract clean content from one or more URLs using Tavily. Handles JS-rendered pages. Supports query-focused chunking.",
    parameters: TavilyExtractToolSchema,
    execute: async (_toolCallId: string, rawParams: Record<string, unknown>) => {
      const urls = Array.isArray(rawParams.urls) ? (rawParams.urls as string[]).filter(Boolean) : [];
      if (urls.length === 0) {
        throw new Error("tavily_extract requires at least one URL.");
      }
      const query = readStringParam(rawParams, "query") || undefined;
      const extractDepth = readStringParam(rawParams, "extract_depth") || undefined;
      const chunksPerSource = readNumberParam(rawParams, "chunks_per_source", {
        integer: true,
      });
      if (chunksPerSource !== undefined && !query) {
        throw new Error("tavily_extract requires query when chunks_per_source is set.");
      }
      const includeImages = rawParams.include_images === true;

      // A web search account, asked for on purpose: the agent named this tool, so a key kept out of web search
      // serves it only when none of the provider's other keys can.
      const resolved = await resolveWebToolConnection({
        tool: "tavily_extract",
        provider: "tavily",
        config: ctx.config,
        use: { kind: "web-search", onPurpose: true, automatic: false },
      });
      if (!resolved.ok) {
        return jsonResult(resolved.result);
      }
      return jsonResult(
        await runTavilyExtract({
          connection: resolved.connection,
          urls,
          query,
          extractDepth,
          chunksPerSource,
          includeImages,
        }),
      );
    },
  };
}
