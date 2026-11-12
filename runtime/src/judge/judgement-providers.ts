/**
 * Which providers the judge can call, and with which models: the catalogue's
 * decision model providers, then the decisions endpoints connected on this
 * installation (judge/decisions-endpoints.ts). The judge service and the model
 * lists (`models.purposes`) both read this, so the Decision Models page offers
 * exactly what the judge can use.
 *
 * The judge uses a decision model whenever it has access to one (operator,
 * 2026-11-08), in this order: the catalogue's `native` rows (TypeSafe's Jev),
 * then the decisions endpoints connected here (connected for nothing but
 * judging), then the catalogue's fallbacks, each provider's first `limited`
 * row (OpenAI's GPT-6 Luna, and Vercel AI Gateway's, OpenRouter's and Google's
 * decision models), OpenRouter's and then Google's after the others (catalogue
 * `judgementFallbackRank`). An unpinned call that fails on one moves to the next
 * (judge/service.ts).
 */
import {
  curatedJudgementChain,
  curatedJudgementFallbackChain,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementOptInRefs,
} from "../catalog/curated-models.js";
import { decisionsEndpoints, type DecisionsEndpoint } from "./decisions-endpoints.js";
import { googleJudgementAdapter } from "./google-adapter.js";
import { openAiDecisionsAdapter, openAiJudgementAdapter } from "./openai-adapter.js";
import { openRouterJudgementAdapter } from "./openrouter-adapter.js";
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
  openRouterJudgementAdapter,
  googleJudgementAdapter,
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

/**
 * The judgement chain, one model per provider, in the order the judge tries
 * them: the catalogue's `native` leads, each decisions endpoint's first model,
 * then the catalogue's fallbacks.
 */
export function judgementChain(sources: JudgementProviderSources = PRODUCTION): string[] {
  const native = curatedJudgementChain();
  const custom = customEndpoints(sources).map((endpoint) => `${endpoint.provider}/${endpoint.models[0]}`);
  const taken = new Set([...native, ...custom].map((ref) => ref.slice(0, ref.indexOf("/"))));
  const fallbacks = curatedJudgementFallbackChain().filter((ref) => !taken.has(ref.slice(0, ref.indexOf("/"))));
  return [...native, ...custom, ...fallbacks];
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
  const lead = judgementChain(sources).find((ref) => ref.slice(0, ref.indexOf("/")) === provider);
  return lead?.slice(lead.indexOf("/") + 1);
}
