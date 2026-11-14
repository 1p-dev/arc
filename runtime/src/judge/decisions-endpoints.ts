/**
 * Decisions endpoints: decision models the operator or an agent connects
 * themselves, on any server that speaks one of the judge's wires (OpenAI's
 * Decisions API, `POST {base}/decisions`, unless the connection names another),
 * for a vendor Player One has no provider for.
 *
 * One is a providers-store connection of type `openai_decisions`, with its
 * base URL, the decision model ids it serves in `meta.decisionModels`, the
 * wire it speaks in `meta.judgementApi` (a catalogue wire, JUDGEMENT_APIS) and
 * where it stands among the judge's fallbacks in `meta.judgementFallbackRank`,
 * and an API key in auth-profiles like any other provider's. The type keeps
 * its first name, which every stored connection carries: a connection stored
 * before the wire could be named has no `judgementApi` and speaks OpenAI's. It
 * has no `api`, so nothing ever routes chat to it, and no discovery, since a
 * decisions server has no standard way to list which of its models decide.
 * The judge serves it with its wire's adapter, and every one of its models
 * joins the chain (judge/judgement-providers.ts): connecting one is choosing
 * it, so it needs no second pick.
 *
 * This module owns the type and the meta keys; the providers tool writes them,
 * the overlay keeps the meta out of config, and the judge and the model lists
 * read them.
 */
import { readProviders, type ProviderRecord } from "../agents/providers/store.js";
import { providerOrderRank } from "../canon/provider-preference.js";
// The format module, not curated-models: the providers overlay reads this module, and needs no catalogue.
import { JUDGEMENT_APIS, type JudgementApi } from "../catalog/catalogue-format.js";

export const DECISIONS_ENDPOINT_TYPE = "openai_decisions";
export const DECISIONS_MODELS_META_KEY = "decisionModels";
export const DECISIONS_API_META_KEY = "judgementApi";
export const DECISIONS_RANK_META_KEY = "judgementFallbackRank";
/** Every meta key a decisions endpoint carries: the judge's, never a config key. */
export const DECISIONS_META_KEYS = [
  DECISIONS_MODELS_META_KEY,
  DECISIONS_API_META_KEY,
  DECISIONS_RANK_META_KEY,
] as const;
/** The wire a decisions endpoint speaks when its connection names none: what every one spoke before it could. */
export const DEFAULT_DECISIONS_API: JudgementApi = "openai-decisions";
/** A decisions endpoint names the models it serves; a handful covers any real endpoint. */
export const MAX_DECISIONS_MODELS = 20;
const MAX_MODEL_ID_LENGTH = 200;

export interface DecisionsEndpoint {
  /** The provider id, as the connection and its accounts name it. */
  provider: string;
  baseUrl: string;
  /** The decision model ids, in the order given; the first is the endpoint's default. */
  models: string[];
  /** The wire it speaks. */
  api: JudgementApi;
  /**
   * Where it stands among the judge's fallbacks, on the catalogue's scale
   * (`judgementFallbackRank`): a whole number from 1. Absent: ahead of every
   * catalogue fallback, as an endpoint always stood.
   */
  rank?: number;
}

/** The wire a decisions endpoint names, or the default when it names none; undefined for one the judge cannot speak. */
export function readDecisionsApi(raw: unknown): JudgementApi | undefined {
  if (raw === undefined) {
    return DEFAULT_DECISIONS_API;
  }
  return JUDGEMENT_APIS.find((api) => api === raw);
}

/** A decisions endpoint's rank: a whole number from 1, or undefined for none (and for anything else). */
export function readDecisionsRank(raw: unknown): number | undefined {
  return Number.isInteger(raw) && (raw as number) >= 1 ? (raw as number) : undefined;
}

/**
 * Validate the model ids a decisions endpoint is connected with: one to twenty
 * ids, de-duplicated, each printable text without spaces. An id may carry
 * slashes, as a gateway's do (`typesafe-ai/jev-1.13.0`).
 */
export function readDecisionsModels(raw: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, message: "a decisions endpoint needs `models`: the decision model ids it serves" };
  }
  const models: string[] = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : "";
    // oxlint-disable-next-line no-control-regex -- control characters are what this refuses.
    if (!id || id.length > MAX_MODEL_ID_LENGTH || /[\s\u0000-\u001f\u007f]/.test(id)) {
      return { ok: false, message: "each of `models` must be a model id: printable text without spaces" };
    }
    if (!models.includes(id)) {
      models.push(id);
    }
  }
  if (models.length > MAX_DECISIONS_MODELS) {
    return { ok: false, message: `a decisions endpoint may name at most ${MAX_DECISIONS_MODELS} models` };
  }
  return { ok: true, value: models };
}

/** The switched-on decisions endpoints among `records`, in store order. */
export function decisionsEndpointsFrom(records: readonly ProviderRecord[]): DecisionsEndpoint[] {
  return records.flatMap((record) => {
    if (record.type !== DECISIONS_ENDPOINT_TYPE || !record.enabled || !record.baseUrl) {
      return [];
    }
    const models = readDecisionsModels(record.meta?.[DECISIONS_MODELS_META_KEY]);
    // A wire this build does not speak leaves the endpoint out, as one with no valid models is.
    const api = readDecisionsApi(record.meta?.[DECISIONS_API_META_KEY]);
    if (!models.ok || !api) {
      return [];
    }
    const rank = readDecisionsRank(record.meta?.[DECISIONS_RANK_META_KEY]);
    return [{ provider: record.id, baseUrl: record.baseUrl, models: models.value, api, ...(rank ? { rank } : {}) }];
  });
}

/**
 * The endpoints in the operator's provider order (the routing store's
 * `providerOrder`, which the Providers page writes): the one order providers
 * have. An endpoint the order does not list comes after every one it does, and
 * endpoints the order does not separate keep the order they were connected in.
 */
export function orderEndpointsByOperator(
  endpoints: readonly DecisionsEndpoint[],
  order: readonly string[],
): DecisionsEndpoint[] {
  return endpoints.toSorted((a, b) => providerOrderRank(a.provider, order) - providerOrderRank(b.provider, order));
}

/** The connected decisions endpoints, read from the providers store; none when the store cannot be read. */
export function decisionsEndpoints(): DecisionsEndpoint[] {
  try {
    return decisionsEndpointsFrom(readProviders());
  } catch {
    // The store is absent in some embedded and test contexts: no endpoints.
    return [];
  }
}
