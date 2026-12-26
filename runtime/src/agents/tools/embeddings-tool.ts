import { randomBytes } from "node:crypto";
import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import type { KindEmbedder, KindEmbedderResult } from "../../embeddings/kind-embedder.js";
import { rankBySimilarity, similarPairs } from "../../embeddings/vector-math.js";
import { writeFileWithinRoot } from "../../infra/fs-safe.js";
import { safeFailureMessage } from "../../logging/safe-failure-message.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, errorResult, textResult, ToolInputError } from "./common.js";

/**
 * `embeddings`: compare texts by meaning on the instance's embedding model
 * (private-repo/1p/plans/semantic-chat-search/sections/01-the-embeddings-tool.md).
 * The texts come in the call; it searches nothing the instance holds, and it
 * takes no path, so it has no file-path surface.
 *
 * The model is the `embedding` kind's first routable row that can serve,
 * through the provider access seam, so a switched-off account or a key kept out
 * of embeddings is never used by itself. The answer names the model and the
 * account kind that billed it.
 *
 * Attached unconditionally, like `decide`: with no embedding model it answers
 * with the seam's reason and where to fix it, and sends nothing.
 */

export const EMBEDDINGS_TOOL_NAME = "embeddings";

const ACTIONS = ["similar", "pairs", "embed"] as const;
type Action = (typeof ACTIONS)[number];

export const MAX_EMBEDDINGS_ITEMS = 256;
const MAX_ITEM_CHARS = 8_000;
const DEFAULT_PAIRS_FLOOR = 0.8;
const MAX_PAIRS_SHOWN = 200;
const PREVIEW_CHARS = 100;
/** Vectors up to this many characters of JSON come back in the answer; larger ones go to a file. */
const INLINE_VECTORS_MAX_CHARS = 16_000;
/** The workspace folder the tool writes vectors into, under a name it picks. */
export const EMBEDDINGS_FOLDER = "embeddings";

const EmbeddingsInput = Type.Object(
  {
    action: stringEnum(ACTIONS, {
      description:
        "similar: rank items by meaning against query. pairs: the most alike pairs of items above floor (near-duplicates, groups). embed: the vectors themselves.",
    }),
    items: Type.Array(Type.String(), {
      minItems: 1,
      maxItems: MAX_EMBEDDINGS_ITEMS,
      description: `The texts, up to ${MAX_EMBEDDINGS_ITEMS}. Each is cut at ${MAX_ITEM_CHARS} characters. Answers refer to them by index, from 0.`,
    }),
    query: Type.Optional(Type.String({ description: "similar only: the text to rank the items against." })),
    floor: Type.Optional(
      Type.Number({
        minimum: 0,
        maximum: 1,
        description: `pairs only: the least similarity a pair needs, 0 to 1 (${DEFAULT_PAIRS_FLOOR} unless given). Near-duplicates sit above 0.9.`,
      }),
    ),
  },
  { additionalProperties: false },
);

type EmbeddingsArgs = { action: Action; items: string[]; query?: string; floor?: number };

export type EmbeddingsToolDeps = {
  open: (cfg: PlayerOneConfig, agentDir: string | undefined) => Promise<KindEmbedderResult>;
  embedDocuments: (embedder: KindEmbedder, texts: string[]) => Promise<number[][]>;
  embedQuery: (embedder: KindEmbedder, text: string) => Promise<number[]>;
  writeVectors: (workspaceDir: string, relativePath: string, body: string) => Promise<void>;
  now: () => Date;
};

export const productionEmbeddingsToolDeps: EmbeddingsToolDeps = {
  open: async (cfg, agentDir) => {
    const { openKindEmbedder } = await import("../../embeddings/kind-embedder.runtime.js");
    return await openKindEmbedder({ cfg, binding: null, agentDir });
  },
  embedDocuments: async (embedder, texts) => {
    const { embedDocuments } = await import("../../embeddings/kind-embedder.runtime.js");
    return await embedDocuments(embedder.provider, texts);
  },
  embedQuery: async (embedder, text) => {
    const { embedQueryText } = await import("../../embeddings/kind-embedder.runtime.js");
    return await embedQueryText(embedder.provider, text);
  },
  writeVectors: (workspaceDir, relativePath, body) =>
    writeFileWithinRoot({ rootDir: workspaceDir, relativePath, data: body, encoding: "utf8", mkdir: true }),
  now: () => new Date(),
};

function readArgs(raw: unknown): EmbeddingsArgs {
  const args = (raw ?? {}) as Record<string, unknown>;
  const action = args.action;
  if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
    throw new ToolInputError(`action must be one of ${ACTIONS.join(", ")}`);
  }
  const items = args.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new ToolInputError("items required: at least one text");
  }
  if (items.length > MAX_EMBEDDINGS_ITEMS) {
    throw new ToolInputError(`items: at most ${MAX_EMBEDDINGS_ITEMS} texts a call, got ${items.length}`);
  }
  const texts = items.map((item, index) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new ToolInputError(`items[${index}] must be a text that is not empty`);
    }
    return item.length > MAX_ITEM_CHARS ? item.slice(0, MAX_ITEM_CHARS) : item;
  });
  const query = typeof args.query === "string" ? args.query.slice(0, MAX_ITEM_CHARS) : undefined;
  if (action === "similar" && !query?.trim()) {
    throw new ToolInputError("similar needs query: the text to rank the items against");
  }
  if (action !== "similar" && args.query !== undefined) {
    throw new ToolInputError(`query is for similar only; ${action} compares the items`);
  }
  if (args.floor !== undefined && action !== "pairs") {
    throw new ToolInputError("floor is for pairs only");
  }
  const floor = args.floor;
  if (floor !== undefined && (typeof floor !== "number" || !Number.isFinite(floor) || floor < 0 || floor > 1)) {
    throw new ToolInputError("floor must be a number from 0 to 1");
  }
  return {
    action: action as Action,
    items: texts,
    ...(query ? { query } : {}),
    ...(floor !== undefined ? { floor } : {}),
  };
}

const round = (value: number, places: number): number => Number(value.toFixed(places));

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1)}…` : flat;
}

/** What every answer says about the model: which one, on which provider, and the account kind that billed it. */
function modelFacts(embedder: KindEmbedder): Record<string, string> {
  return {
    model: embedder.binding.model,
    provider: embedder.providerName,
    ...(embedder.account ? { account: embedder.account } : {}),
  };
}

function vectorsFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return `${EMBEDDINGS_FOLDER}/embeddings-${stamp}-${randomBytes(3).toString("hex")}.json`;
}

export function createEmbeddingsTool(
  options: { config?: PlayerOneConfig; agentDir?: string; workspaceDir?: string },
  deps: EmbeddingsToolDeps = productionEmbeddingsToolDeps,
): AnyAgentTool {
  return {
    label: "Embeddings",
    name: EMBEDDINGS_TOOL_NAME,
    description:
      "Compare texts by meaning with the instance's embedding model. similar ranks items against a query; pairs finds near-duplicates and groups among items; embed returns the vectors (written to a JSON file in your workspace when large). Up to 256 texts a call. Each call embeds every text once and costs a little on the embedding account, which the answer names. It searches nothing the instance holds: for chats, files and memory use context_search.",
    parameters: EmbeddingsInput,
    execute: async (_toolCallId, rawArgs) => {
      const args = readArgs(rawArgs);
      const opened = await deps.open(options.config ?? {}, options.agentDir);
      if (!opened.ok) {
        return errorResult({
          tool: EMBEDDINGS_TOOL_NAME,
          message: opened.reason,
          kind: "config",
          remedy:
            "Nothing was sent. Tell the user that embeddings need an embedding model that can serve (Admin > Accounts & Pools, then Admin > Routing & Models > Other Uses > Memory search), or do this comparison with your own reasoning.",
        });
      }
      const embedder = opened.embedder;
      try {
        if (args.action === "similar") {
          const [query, items] = await Promise.all([
            deps.embedQuery(embedder, args.query ?? ""),
            deps.embedDocuments(embedder, args.items),
          ]);
          const ranked = rankBySimilarity(query, items).map(({ index, score }) => ({
            index,
            score: round(score, 4),
            text: preview(args.items[index] ?? ""),
          }));
          return textResult(JSON.stringify({ status: "ok", ...modelFacts(embedder), ranked }), {
            status: "ok",
            ...modelFacts(embedder),
            ranked,
          });
        }
        const vectors = await deps.embedDocuments(embedder, args.items);
        if (args.action === "pairs") {
          const floor = args.floor ?? DEFAULT_PAIRS_FLOOR;
          const all = similarPairs(vectors, floor);
          const pairs = all.slice(0, MAX_PAIRS_SHOWN).map(({ a, b, score }) => ({ a, b, score: round(score, 4) }));
          const payload = {
            status: "ok",
            ...modelFacts(embedder),
            floor,
            pairs,
            ...(all.length > pairs.length ? { more: all.length - pairs.length } : {}),
          };
          return textResult(JSON.stringify(payload), payload);
        }
        const rounded = vectors.map((vector) => vector.map((value) => round(value, 6)));
        const dimensions = rounded[0]?.length ?? 0;
        const body = JSON.stringify(rounded);
        if (body.length <= INLINE_VECTORS_MAX_CHARS) {
          const payload = {
            status: "ok",
            ...modelFacts(embedder),
            dimensions,
            count: rounded.length,
            vectors: rounded,
          };
          return textResult(JSON.stringify(payload), payload);
        }
        if (!options.workspaceDir) {
          return errorResult({
            tool: EMBEDDINGS_TOOL_NAME,
            message: `${rounded.length} vectors of ${dimensions} values are too large to answer inline, and this session has no workspace to write them to.`,
            kind: "unsupported",
            remedy: "Embed fewer texts at a time, or use similar or pairs, which answer with scores.",
          });
        }
        const file = vectorsFileName(deps.now());
        const document = JSON.stringify({
          model: embedder.binding.model,
          provider: embedder.providerName,
          dimensions,
          vectors: rounded,
        });
        try {
          await deps.writeVectors(options.workspaceDir, file, document);
        } catch (error) {
          // The workspace refused the file (a link out of it, a full disk): the vectors are not kept anywhere.
          return errorResult({
            tool: EMBEDDINGS_TOOL_NAME,
            message: `The vectors could not be written to ${file}: ${safeFailureMessage(error instanceof Error ? error.message : String(error), { maxChars: 300 })}`,
            kind: "unsupported",
            remedy: "Embed fewer texts at a time so they come back inline, or use similar or pairs.",
          });
        }
        const payload = {
          status: "ok",
          ...modelFacts(embedder),
          dimensions,
          count: rounded.length,
          file,
          note: "The file holds { model, provider, dimensions, vectors }, vectors[i] for items[i]. It is in your workspace.",
        };
        return textResult(JSON.stringify(payload), payload);
      } catch (error) {
        return errorResult({
          tool: EMBEDDINGS_TOOL_NAME,
          message: `The embedding model failed: ${safeFailureMessage(error instanceof Error ? error.message : String(error), { maxChars: 400 })}`,
          kind: "transient",
          retriable: true,
          remedy:
            "Retry once. If it fails again, do this comparison with your own reasoning and say embeddings were unavailable.",
        });
      }
    },
  };
}
