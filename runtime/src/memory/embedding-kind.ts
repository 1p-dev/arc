import fsSync from "node:fs";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { modelKey } from "../agents/model-key.js";
import { providerAccessStatus } from "../agents/providers/provider-access.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import {
  kindAccountReason,
  productionKindSources,
  splitKindKey,
  type KindSources,
} from "../agents/routing/kind-sources.js";
import { curatedKindModels } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveUserPath } from "../utils.js";
import {
  defaultEmbeddingModelFor,
  embeddingModelRow,
  embeddingCatalogueProvider,
  MEMORY_EMBEDDING_ADAPTERS,
} from "./embedding-catalogue.js";

/**
 * Embeddings' two lists, read by the kind resolver (routable model lists plan,
 * phase 7). A row is a model on one of memory's adapters, `adapter/model`, with
 * the adapter spelled as `agents.*.memorySearch.provider` always spelled it
 * (`gemini`, not `google`). The order chooses the model a NEW index is built on:
 * the first routable row that can serve when the index is made. It never
 * moves an index that exists (memory/embedding-binding.ts).
 *
 * The default order is each adapter's leading catalogue row, in the operator's
 * provider order and then the adapter table's (OpenAI, Google, Voyage, Mistral,
 * Perplexity, the order "auto" always had), after a local model whose file is
 * on disk, which "auto" always preferred. A provider's other embedding models
 * are offered, in the lower list, until the operator moves one up. A model the
 * operator wrote by hand (`local`, `ollama`, a custom connection) is a row once
 * the seed or the operator has placed it.
 *
 * A provider whose every key the operator kept out of memory search is in the
 * lower list (`kindAccountReason`, the account's stored place), so a NEW index
 * is never built on it by itself: it can bill (routing experience; Frank,
 * 2026-11-14). An index that is built follows its own meta, whatever the list
 * says (embedding-target.ts).
 */

export type EmbeddingAdapter = { id: string; provider: string };

export type EmbeddingKindDeps = {
  sources?: KindSources;
  /** The adapters whose catalogue rows are the list's. Absent: memory's own table. */
  adapters?: readonly EmbeddingAdapter[];
  /** Whether an adapter's provider can be called now. Absent: the provider access seam. */
  blockOf?: (provider: string) => string | undefined;
  /** The local model's path, when one is configured and its file is on disk. Absent: none. */
  localModel?: string;
  /** The credential store whose places keep a key out of memory search. Absent: the agent's own, read when first asked. */
  authStore?: AuthProfileStore;
};

/**
 * The local model "auto" prefers: a configured path to a file that is on disk.
 * A model fetched by name (`hf:` or a URL) is not chosen on its own, since
 * fetching it would be the first thing a new index did.
 */
export function autoLocalModel(local: { modelPath?: string } | undefined): string | undefined {
  const modelPath = local?.modelPath?.trim();
  if (!modelPath || /^(hf:|https?:)/i.test(modelPath)) {
    return undefined;
  }
  try {
    return fsSync.statSync(resolveUserPath(modelPath)).isFile() ? modelPath : undefined;
  } catch {
    return undefined;
  }
}

/** The rows the catalogue names for memory's adapters: the leading row of each, then its others. */
function catalogueRows(adapters: readonly EmbeddingAdapter[]): KindRow[] {
  const rows: KindRow[] = [];
  for (const adapter of adapters) {
    const leading = defaultEmbeddingModelFor(adapter.id);
    for (const model of curatedKindModels("embedding", adapter.provider)) {
      rows.push({
        key: `${adapter.id}/${model.id}`,
        provider: adapter.provider,
        tier: 1,
        ...(model.id === leading ? {} : { offeredOnly: true }),
      });
    }
  }
  return rows;
}

export function embeddingKindOrder(params: { cfg: PlayerOneConfig; agentDir?: string } & EmbeddingKindDeps): KindOrder {
  const { cfg } = params;
  const sources = params.sources ?? productionKindSources("embedding");
  const stored = sources.stored();
  const ignored = sources.ignored();
  const adapters = params.adapters ?? MEMORY_EMBEDDING_ADAPTERS;
  const rows = catalogueRows(adapters);
  if (params.localModel) {
    rows.push({ key: `local/${params.localModel}`, provider: "local", tier: 0 });
  }
  // A model written by hand for a provider the catalogue has no rows for: Ollama, a custom connection, a local file.
  const known = new Set(rows.map((row) => row.key));
  for (const key of [...stored.routable, ...stored.notRoutable]) {
    const parts = splitKindKey(key);
    if (parts && !known.has(key) && !isAdapter(adapters, parts.provider)) {
      known.add(key);
      rows.push({ key, provider: parts.provider, tier: 9, offeredOnly: true });
    }
  }
  const blockOf =
    params.blockOf ??
    ((provider: string) => {
      const status = providerAccessStatus({ provider, cfg, agentDir: params.agentDir });
      return status.ok ? undefined : status.reason;
    });
  return resolveKindOrder({
    kind: "embedding",
    rows,
    stored,
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => {
        // A local file needs no connection, and a self-hosted Ollama is asked when it embeds.
        if (row.provider === "local" || row.provider === "ollama") {
          return undefined;
        }
        return blockOf(row.provider);
      },
      ignored: (row) => {
        const parts = splitKindKey(row.key);
        return parts !== undefined && ignored.has(modelKey(row.provider, parts.model));
      },
      accountReason: kindAccountReason({ kind: "embedding", authStore: params.authStore, agentDir: params.agentDir }),
    },
  });
}

/** Whether an id names one of the adapters, in memory's spelling (`gemini`) or the catalogue's (`google`). */
function isAdapter(adapters: readonly EmbeddingAdapter[], provider: string): boolean {
  const id = embeddingCatalogueProvider(provider);
  return adapters.some((adapter) => adapter.provider === id || adapter.id === provider);
}

/** The model a row names, for `createEmbeddingProvider`. */
export function embeddingRowTarget(row: KindRow): { provider: string; model: string } | undefined {
  return splitKindKey(row.key);
}

/** A vector length the model offers, or undefined: a length it cannot be asked for is not asked for. */
export function offeredDimensions(provider: string, model: string, requested: number | undefined): number | undefined {
  return requested !== undefined && (embeddingModelRow(provider, model)?.dimensionOptions ?? []).includes(requested)
    ? requested
    : undefined;
}
