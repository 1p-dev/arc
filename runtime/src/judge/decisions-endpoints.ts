/**
 * Decisions endpoints: decision models the operator or an agent connects
 * themselves, on any server that speaks OpenAI's Decisions API
 * (`POST {base}/decisions`), for a vendor Player One has no provider for.
 *
 * One is a providers-store connection of type `openai_decisions`, with its
 * base URL and the decision model ids it serves in `meta.decisionModels`, and
 * an API key in auth-profiles like any other provider's. It has no `api`, so
 * nothing ever routes chat to it, and no discovery, since a decisions server
 * has no standard way to list which of its models decide. The judge serves it
 * with the OpenAI decisions adapter and takes it after the catalogue's own
 * judgement providers (judge/judgement-providers.ts): connecting one is choosing
 * it, so it needs no second pick.
 *
 * This module owns the type and the meta key; the providers tool writes them,
 * the overlay keeps the meta out of config, and the judge and the model lists
 * read them.
 */
import { readProviders, type ProviderRecord } from "../agents/providers/store.js";

export const DECISIONS_ENDPOINT_TYPE = "openai_decisions";
export const DECISIONS_MODELS_META_KEY = "decisionModels";
/** A decisions endpoint names the models it serves; a handful covers any real endpoint. */
export const MAX_DECISIONS_MODELS = 20;
const MAX_MODEL_ID_LENGTH = 200;

export interface DecisionsEndpoint {
  /** The provider id, as the connection and its accounts name it. */
  provider: string;
  baseUrl: string;
  /** The decision model ids, in the order given; the first is the endpoint's default. */
  models: string[];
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
    return models.ok ? [{ provider: record.id, baseUrl: record.baseUrl, models: models.value }] : [];
  });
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
