/**
 * Which providers the judge can call, and with which models: the catalogue's
 * decision model providers, then the decisions endpoints connected on this
 * installation (judge/decisions-endpoints.ts). The judge service and the model
 * lists (`models.purposes`) both read this, so the Decision Models page offers
 * exactly what the judge can use.
 *
 * No provider is named here. A catalogue provider's adapter is its wire's
 * (judge/wires.ts), made from what its catalogue file says: the wire
 * (`judgementApi`) and, where the wire does not put it, the decisions path
 * (`judgementPath`). An endpoint's is its connection's wire. So a decision
 * provider on a wire the judge speaks is added with catalogue rows alone.
 *
 * The judge uses a decision model whenever it has access to one (operator,
 * 2026-11-08), in this order: the catalogue's `native` rows, each provider's
 * leading one, then the fallbacks by rank: the decisions endpoints connected
 * here, every model of each, and each catalogue provider's first `limited` row
 * (catalogue `judgementFallbackRank`, absent meaning 0). An endpoint with no
 * rank stands at 0 and ahead of any catalogue fallback of its rank, which is
 * where every endpoint stood before an endpoint could take a rank. An unpinned
 * call that fails on one moves to the next (judge/service.ts).
 */
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { readRoutingTable } from "../agents/routing/store.js";
import {
  curatedJudgementChain,
  curatedJudgementFallbacks,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementOptInRefs,
  curatedJudgementWire,
} from "../catalog/curated-models.js";
import { decisionsEndpoints, orderEndpointsByOperator, type DecisionsEndpoint } from "./decisions-endpoints.js";
import type { JudgementAdapter } from "./types.js";
import { wireAdapter } from "./wires.js";

/** Seams a test replaces. */
export interface JudgementProviderSources {
  endpoints: () => DecisionsEndpoint[];
}

/** The operator's provider order; none when the routing store cannot be read (embedded and test contexts). */
function operatorProviderOrder(): string[] {
  try {
    return readRoutingTable().providerOrder ?? [];
  } catch {
    return [];
  }
}

const PRODUCTION: JudgementProviderSources = {
  endpoints: () => orderEndpointsByOperator(decisionsEndpoints(), operatorProviderOrder()),
};

function providerOf(ref: string): string {
  return ref.slice(0, ref.indexOf("/"));
}

/** The catalogue's decision model providers, in the order the chain meets them, each once. */
function catalogueProviders(): string[] {
  const refs = [...curatedJudgementChain(), ...curatedJudgementFallbacks().map((fallback) => fallback.ref)];
  return [...new Set(refs.map(providerOf))];
}

/**
 * One adapter per catalogue decision provider whose wire this build speaks. A
 * provider whose file names no wire this build knows (a lenient read set a
 * newer one aside) has none, and the chain passes over it.
 */
function catalogueAdapters(): JudgementAdapter[] {
  return catalogueProviders().flatMap((provider) => {
    const wire = curatedJudgementWire(provider);
    if (!wire) {
      return [];
    }
    const vendor = getKnownProvider(provider)?.displayName ?? provider;
    return [wireAdapter(wire.api, { provider, vendor, ...(wire.path ? { path: wire.path } : {}) })];
  });
}

/** The decisions endpoints that are not a catalogue decision provider: an endpoint never stands in for one. */
function customEndpoints(sources: JudgementProviderSources): DecisionsEndpoint[] {
  const known = new Set(catalogueProviders());
  return sources.endpoints().filter((endpoint) => !known.has(endpoint.provider));
}

/** Every adapter the judge can call now: the catalogue's, then one per decisions endpoint. */
export function judgementAdapters(sources: JudgementProviderSources = PRODUCTION): JudgementAdapter[] {
  const endpoints = customEndpoints(sources).map((endpoint) =>
    wireAdapter(endpoint.api, { provider: endpoint.provider, vendor: endpoint.provider }),
  );
  return [...catalogueAdapters(), ...endpoints];
}

/** The providers the judge has an adapter for. */
export function judgementProviderIds(sources: JudgementProviderSources = PRODUCTION): string[] {
  return judgementAdapters(sources).map((adapter) => adapter.provider);
}

/**
 * The judgement chain, in the order the judge tries it: the catalogue's
 * `native` leads (one model per provider), then the fallbacks by rank, the
 * decisions endpoints (every model of each, in the order it names them) ahead
 * of the catalogue's fallbacks (one model per provider) within a rank.
 */
export function judgementChain(sources: JudgementProviderSources = PRODUCTION): string[] {
  const endpoints = customEndpoints(sources).map((endpoint) => ({
    refs: endpoint.models.map((model) => `${endpoint.provider}/${model}`),
    rank: endpoint.rank ?? 0,
  }));
  const fallbacks = curatedJudgementFallbacks().map((fallback) => ({ refs: [fallback.ref], rank: fallback.rank }));
  // A stable sort: the endpoints are listed first, so within a rank they stay ahead.
  const ranked = [...endpoints, ...fallbacks].toSorted((a, b) => a.rank - b.rank);
  return [...curatedJudgementChain(), ...ranked.flatMap((entry) => entry.refs)];
}

/** The catalogue's `limited` rows, every one of which a call or the operator may name. */
export function judgementOptInRefs(): string[] {
  return curatedJudgementOptInRefs();
}

/** The decisions endpoint with this provider id, when it is one. */
export function decisionsEndpointFor(
  provider: string,
  sources: JudgementProviderSources = PRODUCTION,
): DecisionsEndpoint | undefined {
  return customEndpoints(sources).find((endpoint) => endpoint.provider === provider);
}

/** The decision model ids a provider offers for choosing: its catalogue rows, or a decisions endpoint's models. */
export function judgementOfferedModelIds(provider: string, sources: JudgementProviderSources = PRODUCTION): string[] {
  return decisionsEndpointFor(provider, sources)?.models ?? curatedJudgementOfferedModelIdsForProvider(provider);
}

/** The model a provider judges with when nothing is chosen, or undefined when it offers none. */
export function judgementDefaultFor(
  provider: string,
  sources: JudgementProviderSources = PRODUCTION,
): string | undefined {
  const lead = judgementChain(sources).find((ref) => providerOf(ref) === provider);
  return lead?.slice(lead.indexOf("/") + 1);
}

/**
 * Every `provider/model` the Decision Models page offers beyond the chain's
 * rows: each catalogue provider's other native models and its opt-in rows, so
 * a pick the old setting could name (any offered model) is a row the lists can
 * hold. A decisions endpoint's models are already chain rows.
 */
export function judgementOfferedRefs(sources: JudgementProviderSources = PRODUCTION): string[] {
  return catalogueProviders().flatMap((provider) =>
    judgementOfferedModelIds(provider, sources).map((id) => `${provider}/${id}`),
  );
}
