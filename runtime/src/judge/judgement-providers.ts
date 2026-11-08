/**
 * Which providers the judge can call, and with which models: the catalogue's
 * judgement providers, then the decisions endpoints connected on this
 * installation (judge/decisions-endpoints.ts). The judge service and the model
 * lists (`models.purposes`) both read this, so the Judgement Models page offers
 * exactly what the judge can use.
 *
 * Catalogue providers keep the catalogue's rules: its `native` rows lead the
 * chain, and its opt-in rows (a chat model that can also judge, or a gateway's
 * decision models) answer only when chosen or pinned, so connecting a key for
 * something else never changes what judges. A decisions endpoint joins the
 * chain after them with its first model, since it was connected for nothing
 * but judging.
 */
import {
  curatedJudgementChain,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementOptInRefs,
} from "../catalog/curated-models.js";
import { decisionsEndpoints, type DecisionsEndpoint } from "./decisions-endpoints.js";
import { openAiDecisionsAdapter, openAiJudgementAdapter } from "./openai-adapter.js";
import type { JudgementAdapter } from "./types.js";
import { typeSafeJudgementAdapter } from "./typesafe-adapter.js";

/**
 * Vercel AI Gateway serves OpenAI's Decisions API under `/v1` and routes it to
 * any decision model it carries (vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions,
 * read 2026-11-08). Its connection's base is the root, where the Messages API lives.
 */
const vercelAiGatewayJudgementAdapter = openAiDecisionsAdapter({
  provider: "vercel-ai-gateway",
  vendor: "Vercel AI Gateway",
  fixedBaseUrl: "https://ai-gateway.vercel.sh/v1",
});

const CATALOGUE_ADAPTERS: readonly JudgementAdapter[] = [
  typeSafeJudgementAdapter,
  openAiJudgementAdapter,
  vercelAiGatewayJudgementAdapter,
];

/** Seams a test replaces. */
export interface JudgementProviderSources {
  endpoints: () => DecisionsEndpoint[];
}

const PRODUCTION: JudgementProviderSources = { endpoints: decisionsEndpoints };

function endpointAdapter(endpoint: DecisionsEndpoint): JudgementAdapter {
  return openAiDecisionsAdapter({ provider: endpoint.provider, vendor: endpoint.provider });
}

/** Every adapter the judge can call now: the catalogue's, then one per decisions endpoint. */
export function judgementAdapters(sources: JudgementProviderSources = PRODUCTION): JudgementAdapter[] {
  const known = new Set(CATALOGUE_ADAPTERS.map((adapter) => adapter.provider));
  // An endpoint never shadows a catalogue provider's adapter, whatever id it was given.
  const custom = sources.endpoints().filter((endpoint) => !known.has(endpoint.provider));
  return [...CATALOGUE_ADAPTERS, ...custom.map(endpointAdapter)];
}

/** The providers the judge has an adapter for. */
export function judgementProviderIds(sources: JudgementProviderSources = PRODUCTION): string[] {
  return judgementAdapters(sources).map((adapter) => adapter.provider);
}

function customEndpoints(sources: JudgementProviderSources): DecisionsEndpoint[] {
  const known = new Set(CATALOGUE_ADAPTERS.map((adapter) => adapter.provider));
  return sources.endpoints().filter((endpoint) => !known.has(endpoint.provider));
}

/** The judgement chain: the catalogue's leading row per provider, then each decisions endpoint's first model. */
export function judgementChain(sources: JudgementProviderSources = PRODUCTION): string[] {
  return [
    ...curatedJudgementChain(),
    ...customEndpoints(sources).map((endpoint) => `${endpoint.provider}/${endpoint.models[0]}`),
  ];
}

/** The `provider/model` refs that judge only when chosen or pinned. */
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

/** The judgement model ids a provider offers for choosing: its catalogue rows, or a decisions endpoint's models. */
export function judgementOfferedModelIds(provider: string, sources: JudgementProviderSources = PRODUCTION): string[] {
  return decisionsEndpointFor(provider, sources)?.models ?? curatedJudgementOfferedModelIdsForProvider(provider);
}

/** The model a provider judges with when nothing is chosen, or undefined when it judges only when chosen. */
export function judgementDefaultFor(provider: string, sources: JudgementProviderSources = PRODUCTION): string | undefined {
  const lead = judgementChain(sources).find((ref) => ref.slice(0, ref.indexOf("/")) === provider);
  return lead?.slice(lead.indexOf("/") + 1);
}
