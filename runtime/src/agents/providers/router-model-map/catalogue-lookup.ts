import {
  curatedInheritedDisabledRow,
  curatedProviderIds,
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  curatedSuccessor,
  type CuratedModel,
} from "../../../catalog/curated-models.js";
import type { ModelApi } from "../../../config/types.models.js";
import type { RouterCanonicalModelRow, RouterCatalogueLookup } from "./mapping.js";

/**
 * Canonical maker providers searched for unique bare-id matches (plan.md §3.3).
 * Aggregator providers (openrouter, vercel-ai-gateway, github-copilot, bedrock,
 * vertex) are excluded from bare-id lookup so a bare model id such as
 * `claude-opus-5-5` uniquely resolves to its maker row (`anthropic/claude-opus-5-5`).
 */
const CANONICAL_MAKER_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "mistral",
  "deepseek",
  "moonshot",
  "minimax",
  "zai",
  "kimi",
] as const;

const MAX_SUPERSESSION_HOPS = 4;

function toRouterCanonicalRow(row: CuratedModel): RouterCanonicalModelRow {
  const capabilities = row.capabilities
    ? (Object.fromEntries(
        Object.entries(row.capabilities).filter(([, grade]) => grade !== undefined),
      ) as RouterCanonicalModelRow["capabilities"])
    : undefined;
  return {
    provider: row.provider,
    id: row.id,
    name: row.name,
    ...(row.api ? { api: row.api as ModelApi } : {}),
    reasoning: Boolean(row.reasoning),
    input: [...row.input],
    ...(typeof row.contextWindow === "number" && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {}),
    ...(typeof row.maxTokens === "number" && row.maxTokens > 0 ? { maxTokens: row.maxTokens } : {}), // secret-scan-ok: model output token limit
    ...(row.cost ? { cost: { ...row.cost } } : {}),
    ...(capabilities && Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(row.manualOnly ? { manualOnly: true } : {}),
  };
}

function findDirectRow(provider: string, id: string): CuratedModel | undefined {
  const rows = curatedRowsForProvider(provider);
  if (rows.length === 0) {
    return undefined;
  }
  const canonicalId = curatedRowIdForSpelling(provider, id) ?? id;
  const target = canonicalId.trim().toLowerCase();
  return rows.find((row) => row.id.toLowerCase() === target);
}

function findCuratedRow(
  provider: string,
  id: string,
  opts?: { followSupersession?: boolean },
): RouterCanonicalModelRow | undefined {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmedId = id.trim();
  if (!normalizedProvider || !trimmedId) {
    return undefined;
  }
  const direct = findDirectRow(normalizedProvider, trimmedId);
  if (direct) {
    return toRouterCanonicalRow(direct);
  }
  if (opts?.followSupersession === false) {
    return undefined;
  }
  let current = trimmedId;
  const seen = new Set<string>([current.toLowerCase()]);
  for (let hop = 0; hop < MAX_SUPERSESSION_HOPS; hop += 1) {
    const next = curatedSuccessor(normalizedProvider, current);
    if (!next) {
      break;
    }
    const lower = next.trim().toLowerCase();
    if (!lower || seen.has(lower)) {
      break;
    }
    seen.add(lower);
    const resolved = findDirectRow(normalizedProvider, next);
    if (resolved) {
      return toRouterCanonicalRow(resolved);
    }
    current = next;
  }
  return undefined;
}

/**
 * Live `RouterCatalogueLookup` backed directly by the signed curated catalogue
 * (`player-one/plugin-sdk/curated-models`), with zero copied model metadata.
 */
export function createCuratedRouterCatalogueLookup(includeInheritedDisabled = false): RouterCatalogueLookup {
  const find = (provider: string, id: string, opts?: { followSupersession?: boolean }) => {
    const row = includeInheritedDisabled ? curatedInheritedDisabledRow(`${provider.trim()}/${id.trim()}`) : undefined;
    return findCuratedRow(provider, id, opts) ?? (row ? toRouterCanonicalRow(row) : undefined);
  };
  return {
    findRow: find,
    findByBareId(id, opts) {
      const available = new Set(curatedProviderIds().map((provider) => provider.toLowerCase()));
      const hits: RouterCanonicalModelRow[] = [];
      for (const provider of CANONICAL_MAKER_PROVIDERS) {
        if (!available.has(provider)) {
          continue;
        }
        const hit = find(provider, id, opts);
        if (hit) {
          hits.push(hit);
        }
      }
      return hits;
    },
  };
}
