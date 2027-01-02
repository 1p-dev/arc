import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { playerOnePlanIdInUse } from "../agents/providers/player-one-plan-in-use.js";
import { connectionProviderName } from "../agents/providers/provider-access-message.js";
import { providerAccessStatus, type ProviderAccessReason, rowUse } from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import { describeKindPoolRefusal } from "../agents/routing/kind-pool-refusal.js";
import { describeKindDrop, turnedOffRefusal, type KindOrder } from "../agents/routing/kind-resolver.js";
import { isPlayerOneTrialProvider } from "../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import type { PluginWebSearchProviderEntry, WebSearchProviderToolDefinition } from "../plugins/types.js";
import { resolveBundledPluginWebSearchProviders } from "../plugins/web-search-providers.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { resolveRuntimeWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { sortWebSearchProvidersForAutoDetect } from "../plugins/web-search-providers.shared.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import { resolveWebToolConnection } from "./connection.js";
import { withPlayerOneTrialSearch } from "./player-one-trial-search.js";
import { type WebSearchKindSources, webSearchKindOrder } from "./search-kind.js";

type WebSearchConfig = NonNullable<PlayerOneConfig["tools"]>["web"] extends infer Web
  ? Web extends { search?: infer Search }
    ? Search
    : undefined
  : undefined;

export type ResolveWebSearchDefinitionParams = {
  config?: PlayerOneConfig;
  sandboxed?: boolean;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  providerId?: string;
  preferRuntimeProviders?: boolean;
};

export type RunWebSearchParams = ResolveWebSearchDefinitionParams & {
  args: Record<string, unknown>;
};

function resolveSearchConfig(cfg?: PlayerOneConfig): WebSearchConfig {
  const search = cfg?.tools?.web?.search;
  if (!search || typeof search !== "object") {
    return undefined;
  }
  return search as WebSearchConfig;
}

export function resolveWebSearchEnabled(params: { search?: WebSearchConfig; sandboxed?: boolean }): boolean {
  if (typeof params.search?.enabled === "boolean") {
    return params.search.enabled;
  }
  if (params.sandboxed) {
    return true;
  }
  return true;
}

/**
 * Whether `provider` can search now, as a value: a search that needs no key
 * always can; one that runs on a provider's connection can while the provider
 * access seam says that connection serves (connected, switched on, an API-key
 * account able to serve). Read live, without reading a key, so a provider
 * connected on the Accounts page counts at once.
 */
export function webSearchProviderAccess(
  provider: Pick<PluginWebSearchProviderEntry, "connection">,
  config?: PlayerOneConfig,
): { usable: true } | { usable: false; reason: ProviderAccessReason } {
  if (!provider.connection) {
    return { usable: true };
  }
  const status = providerAccessStatus({ provider: provider.connection, cfg: config });
  return status.ok ? { usable: true } : { usable: false, reason: status.reason };
}

export function listWebSearchProviders(params?: { config?: PlayerOneConfig }): PluginWebSearchProviderEntry[] {
  return withPlayerOneTrialSearch(
    resolveRuntimeWebSearchProviders({ config: params?.config, bundledAllowlistCompat: true }),
  );
}

/**
 * The bundled search providers a search reads when it is handed none
 * (`resolveWebSearchProviderId`, `resolveWebSearchDefinition`), under the same
 * allowlist compatibility: a `plugins.allow` that leaves a bundled search
 * plugin out keeps it, and one the operator denied or switched off stays out.
 * Built from the bundled registrations, so it loads no plugin.
 */
export function listBundledWebSearchProvidersForSearch(params?: {
  config?: PlayerOneConfig;
}): PluginWebSearchProviderEntry[] {
  return resolveBundledPluginWebSearchProviders({
    config: params?.config,
    bundledAllowlistCompat: true,
  });
}

export function listConfiguredWebSearchProviders(params?: {
  config?: PlayerOneConfig;
}): PluginWebSearchProviderEntry[] {
  return resolvePluginWebSearchProviders({
    config: params?.config,
    bundledAllowlistCompat: true,
  });
}

/**
 * The search providers a call tries, in order: Web Search's routable list
 * (`webSearchKindOrder`: what the operator placed, then the plugins' declared
 * order, the providers that need no key last), each able to serve now. A
 * provider that cannot serve, whose model is ignored or that sits in the
 * not-routable list is passed over. Empty when none can.
 */
export function webSearchCandidates(params: {
  config?: PlayerOneConfig;
  providers: readonly PluginWebSearchProviderEntry[];
  sources?: WebSearchKindSources;
  /** The credential store whose places keep a key out of web search. Absent: the agent's own. */
  authStore?: AuthProfileStore;
}): { candidates: PluginWebSearchProviderEntry[]; order: KindOrder } {
  const order = webSearchKindOrder(params);
  logKindRouteDecision("web-search", order);
  const byId = new Map(params.providers.map((provider) => [provider.id, provider] as const));
  return {
    order,
    candidates: order.candidates.flatMap((row) =>
      byId.has(row.key) ? [byId.get(row.key) as PluginWebSearchProviderEntry] : [],
    ),
  };
}

/**
 * The search provider that answers first: the first candidate of the routable
 * list, or, when none can serve, the first provider the plugins declare (whose
 * answer then names why it cannot). Empty when no search plugin is loaded.
 */
export function resolveWebSearchProviderId(params: {
  config?: PlayerOneConfig;
  providers?: PluginWebSearchProviderEntry[];
  sources?: WebSearchKindSources;
}): string {
  const providers = sortWebSearchProvidersForAutoDetect(
    params.providers ??
      resolveBundledPluginWebSearchProviders({
        config: params.config,
        bundledAllowlistCompat: true,
      }),
  );
  const { candidates } = webSearchCandidates({ config: params.config, providers, sources: params.sources });
  const first = candidates[0];
  if (first) {
    logVerbose(`web_search: "${first.id}" is first in the routable list that can serve`);
    return first.id;
  }
  return providers[0]?.id ?? "";
}

/** The search providers whose account serves search and no chat (held to the catalogue by a test). */
const SEARCH_ONLY_PROVIDERS = "Brave, Firecrawl, Exa or Tavily";

/** What a failed search says when the operator has no search provider of their own, with how the agent passes it on. */
const SEARCH_DOWN_MESSAGE =
  `Web search isn't working right now. You can try again in a little while, or connect a search service of your own: ${SEARCH_ONLY_PROVIDERS}, under Admin > Accounts & Pools.` +
  " (For the assistant: tell the person this once in a chat, not after every failed search. Your own words are fine if both ways out are in them. Where links work, link [Accounts & Pools](/admin/accounts).)";

/** Whether `provider` is one the operator connected, able to serve now or not. */
function isOwnSearchProvider(provider: PluginWebSearchProviderEntry, config?: PlayerOneConfig): boolean {
  const access = webSearchProviderAccess(provider, config);
  const absent = !access.usable && (access.reason === "not-connected" || access.reason === "needs-api-key");
  return provider.connection !== undefined && !isPlayerOneTrialProvider(provider.connection) && !absent;
}

/**
 * The note a keyless search's answer carries when it answered because no
 * search provider that needs a connection could, so the agent can tell the
 * operator what would search better and where to connect it.
 */
function noConnectedSearchProviderNotice(providers: PluginWebSearchProviderEntry[], used: string): string {
  const names = [
    ...new Set(
      providers.flatMap((provider) => (provider.connection ? [connectionProviderName(provider.connection)] : [])),
    ),
  ];
  const every = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : (names[0] ?? "");
  // On a trial, only those whose account can't serve chat: connecting one that can would end the trial.
  const list = playerOnePlanIdInUse() === undefined ? every : SEARCH_ONLY_PROVIDERS;
  return list
    ? `No search provider is connected, so this search ran on ${used}, which needs no key. Connecting ${list} on the Accounts page (Admin → Accounts & Pools) gives web search a provider of its own.`
    : `No search provider is connected, so this search ran on ${used}, which needs no key.`;
}

type DroppableSearchFilter = "country" | "language";

const DROPPABLE_FILTERS: readonly DroppableSearchFilter[] = ["country", "language"];
const TIME_FILTERS = ["freshness", "date_after", "date_before"] as const;
const RATE_LIMIT_REASON = /\b429\b|rate[- ]?limit|too many requests/i;

function hasFilter(args: Record<string, unknown>, name: string): boolean {
  return typeof args[name] === "string" && args[name].trim().length > 0;
}

/** Filters a failover provider cannot apply, from its schema or an `unsupported_*` refusal. */
function unsupportedFailoverFilters(
  args: Record<string, unknown>,
  definition: WebSearchProviderToolDefinition,
  result?: Record<string, unknown>,
): { droppable: DroppableSearchFilter[]; timeReason?: string } {
  if (result) {
    if (result.error === "unsupported_freshness" || result.error === "unsupported_date_filter") {
      const msg = typeof result.message === "string" ? result.message.trim() : "";
      return { droppable: [], timeReason: msg || String(result.error) };
    }
    return {
      droppable: DROPPABLE_FILTERS.filter((name) => result.error === `unsupported_${name}` && hasFilter(args, name)),
    };
  }
  const props = (definition.parameters as { properties?: unknown } | undefined)?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return { droppable: [] };
  }
  const missingTime = TIME_FILTERS.find((name) => hasFilter(args, name) && !(name in props));
  if (missingTime) {
    const label = missingTime === "freshness" ? "freshness" : "date";
    return { droppable: [], timeReason: `${label} filtering is not supported` };
  }
  return { droppable: DROPPABLE_FILTERS.filter((name) => hasFilter(args, name) && !(name in props)) };
}

/**
 * The note an answer carries when an earlier provider in the list failed and a later one answered. A provider whose
 * accounts this turn may not use (T-1207) is told by the seam's own sentence, worded for the turn (the reason only for
 * an outsider, the account and its switch for the operator), never as "not connected".
 */
function failoverNotice(
  failed: readonly SearchFailure[],
  used: string,
  droppedFilters: readonly DroppableSearchFilter[] = [],
): string {
  const refused = [...new Set(failed.flatMap((entry) => (entry.sentence ? [entry.sentence] : [])))];
  const others = failed.filter((entry) => !entry.sentence);
  const named = others.map((entry) => `${entry.label} (${entry.reason})`).join(", ");
  const plural = droppedFilters.length > 1;
  const dropped =
    droppedFilters.length > 0
      ? ` The ${droppedFilters.join(" and ")} ${plural ? "filters were" : "filter was"} dropped because ${used} does not support ${plural ? "them" : "it"}.`
      : "";
  const tail = `this answer is from ${used}, the next provider in the Web Search list.${dropped}`;
  if (refused.length === 0) {
    return `Web search could not use ${named}, so ${tail}`;
  }
  return others.length > 0
    ? `${refused.join(" ")} Web search could not use ${named} either, so ${tail}`
    : `${refused.join(" ")} So ${tail}`;
}

/** A provider the search could not use: its label and reason, and for a turn refusal the seam's sentence. */
type SearchFailure = { label: string; reason: string; sentence?: string };

/**
 * The seam's sentence for a provider refused for this turn by its accounts' own switches, or because the chat's account
 * pools can't be read (an `unavailable` that carries a sentence), else undefined.
 */
function turnRefusalSentence(
  provider: PluginWebSearchProviderEntry | undefined,
  reason: string,
  config: PlayerOneConfig | undefined,
): string | undefined {
  if (
    !provider?.connection ||
    (reason !== "not-for-others" && reason !== "not-for-unattended" && reason !== "unavailable")
  ) {
    return undefined;
  }
  const status = providerAccessStatus({ provider: provider.connection, cfg: config });
  return !status.ok && status.message ? status.message : undefined;
}

/**
 * The rows of the list ahead of the one that answered that the list passed
 * over, as the speech notice names them (tts/speech-kind.ts): switched off,
 * kept out, blocked, or unable to serve. A provider nobody connected for
 * search and nobody placed was never in use, so it is not named: an instance
 * with one search provider would otherwise say so under every answer.
 */
function passedOverAhead(
  order: KindOrder,
  used: string,
  providers: readonly PluginWebSearchProviderEntry[],
  config?: PlayerOneConfig,
): SearchFailure[] {
  const ahead: SearchFailure[] = [];
  for (const state of order.routable) {
    if (state.row.key === used) {
      break;
    }
    const kept = state.kept;
    if (
      !kept ||
      (!state.placed &&
        kept.drop === "provider_unavailable" &&
        (kept.detail === "not-connected" || kept.detail === "needs-api-key"))
    ) {
      continue;
    }
    const provider = providers.find((entry) => entry.id === state.row.key);
    const reason = kept.drop === "provider_unavailable" ? kept.detail : describeKindDrop(kept);
    const sentence =
      kept.drop === "provider_unavailable" ? turnRefusalSentence(provider, kept.detail, config) : undefined;
    ahead.push({ label: provider?.label ?? state.row.key, reason, ...(sentence ? { sentence } : {}) });
  }
  return ahead;
}

/** An answer that is the provider's own failure: the connection's reason, which the next provider may not share. */
function failureReasonOf(result: Record<string, unknown>): string | undefined {
  return typeof result.error === "string" && result.error.startsWith("provider_") ? result.error : undefined;
}

type SearchAttempt =
  | { ok: true; result: Record<string, unknown>; dropped?: DroppableSearchFilter[] }
  | { ok: false; reason: string; thrown?: unknown; result?: Record<string, unknown>; skippedForTimeFilter?: boolean };

/**
 * One provider's try: its connection step in front (the key and endpoint come
 * from its provider's connection through the provider access seam, read when
 * the search runs; a connection that cannot serve is a failure with the seam's
 * reason, and the provider is never called), then its tool. A thrown error is
 * a failure too, and the caller may move on to the next provider.
 */
async function attemptSearch(params: {
  provider: PluginWebSearchProviderEntry;
  definition: WebSearchProviderToolDefinition;
  config?: PlayerOneConfig;
  args: Record<string, unknown>;
  /** The call named the provider: a key kept out of web search may serve it. */
  onPurpose: boolean;
  /** The operator allowed its row, which the list chose: a key kept out of web search serves it only if it cannot bill. */
  allowed?: boolean;
  /** True when an earlier provider failed and failover reached this one. */
  failover?: boolean;
}): Promise<SearchAttempt> {
  const { provider, definition, config, failover } = params;
  let args = params.args;
  const dropped: DroppableSearchFilter[] = [];
  const strip = (names: readonly DroppableSearchFilter[]) => {
    args = { ...args };
    for (const name of names) {
      delete args[name];
      if (!dropped.includes(name)) {
        dropped.push(name);
      }
    }
  };
  if (failover) {
    const check = unsupportedFailoverFilters(args, definition);
    if (check.timeReason) {
      return { ok: false, reason: check.timeReason, skippedForTimeFilter: true };
    }
    if (check.droppable.length > 0) {
      strip(check.droppable);
    }
  }
  try {
    // The account is chosen for web search: a key kept out of it never serves a provider the list chose by itself.
    const resolved = provider.connection
      ? await resolveWebToolConnection({
          tool: `web_search (${provider.id})`,
          provider: provider.connection,
          config,
          use: rowUse("web-search", { named: params.onPurpose, allowed: params.allowed }),
        })
      : undefined;
    if (resolved && !resolved.ok) {
      return { ok: false, reason: resolved.reason, result: resolved.result };
    }
    for (let step = 0; step <= DROPPABLE_FILTERS.length; step += 1) {
      const result = resolved?.ok
        ? await definition.execute(args, resolved.connection)
        : await definition.execute(args);
      const reason = failureReasonOf(result);
      if (reason) {
        return { ok: false, reason, result };
      }
      const check = failover ? unsupportedFailoverFilters(args, definition, result) : undefined;
      if (check?.timeReason) {
        return { ok: false, reason: check.timeReason, result, skippedForTimeFilter: true };
      }
      if (check && check.droppable.length > 0) {
        strip(check.droppable);
        continue;
      }
      return dropped.length > 0 ? { ok: true, result, dropped } : { ok: true, result };
    }
    return { ok: false, reason: "unsupported search filter" };
  } catch (thrown) {
    if (thrown instanceof Error && thrown.name === "ToolInputError") {
      throw thrown; // The call's own mistake, which the agent corrects by its words: no other provider is tried.
    }
    return { ok: false, reason: thrown instanceof Error ? thrown.message : String(thrown), thrown };
  }
}

/**
 * The tool that walks the candidates: the first provider answers, and when it
 * fails the next does, with a `notice` saying which failed, and which rows
 * ahead of it the list passed over (a provider switched off says so, as a
 * speech provider does). A call that names
 * its provider has one candidate and no fallback. When every provider failed
 * the first one's own failure is the answer (its thrown error, or the seam's
 * reason as a value), as it was when the first provider was the only one.
 */
function withFailover(params: {
  candidates: ReadonlyArray<{
    provider: PluginWebSearchProviderEntry;
    definition?: WebSearchProviderToolDefinition;
    /** Named by the call: chosen on purpose. */
    onPurpose: boolean;
    /** Allowed by the operator, and chosen by the list: a kept-out key serves it only if it cannot bill. */
    allowed?: boolean;
  }>;
  create: (provider: PluginWebSearchProviderEntry) => WebSearchProviderToolDefinition | null;
  head: WebSearchProviderToolDefinition;
  providers: PluginWebSearchProviderEntry[];
  /** The operator put the first provider first on purpose: a keyless one needs no apology. */
  keylessIsChosen: boolean;
  /** The list the candidates came from, for the rows it passed over. Absent: the call named its provider. */
  order?: KindOrder;
  config?: PlayerOneConfig;
}): WebSearchProviderToolDefinition {
  const { candidates, create, head, config } = params;
  return {
    ...head,
    execute: async (args) => {
      const failed: SearchFailure[] = [];
      let first: SearchAttempt | undefined;
      let skippedForTimeFilter = false;
      for (const entry of candidates) {
        const definition = (entry.definition ??= create(entry.provider) ?? undefined);
        const attempt: SearchAttempt = definition
          ? await attemptSearch({
              provider: entry.provider,
              definition,
              config,
              args,
              onPurpose: entry.onPurpose,
              allowed: entry.allowed,
              failover: !entry.onPurpose && failed.length > 0,
            })
          : { ok: false, reason: "it has no search tool here" };
        if (attempt.ok) {
          const keyless = !entry.provider.connection;
          const passed = params.order ? passedOverAhead(params.order, entry.provider.id, params.providers, config) : [];
          if (passed.length > 0 || failed.length > 0) {
            return {
              ...attempt.result,
              notice: failoverNotice([...passed, ...failed], entry.provider.label, attempt.dropped),
            };
          }
          return keyless && !params.keylessIsChosen
            ? { ...attempt.result, notice: noConnectedSearchProviderNotice(params.providers, entry.provider.label) }
            : attempt.result;
        }
        if (attempt.skippedForTimeFilter) {
          skippedForTimeFilter = true;
        }
        first ??= attempt;
        const sentence =
          typeof attempt.result?.message === "string" &&
          (attempt.reason === "not-for-others" ||
            attempt.reason === "not-for-unattended" ||
            attempt.reason === "only-when-picked" ||
            attempt.reason === "not-in-pool")
            ? attempt.result.message
            : undefined;
        failed.push({ label: entry.provider.label, reason: attempt.reason, ...(sentence ? { sentence } : {}) });
      }
      if (skippedForTimeFilter) {
        const limited = [...new Set(failed.filter((e) => RATE_LIMIT_REASON.test(e.reason)).map((e) => e.label))];
        if (limited.length > 0) {
          const timeFilter = hasFilter(args, "freshness")
            ? hasFilter(args, "date_after") || hasFilter(args, "date_before")
              ? "freshness or date filtering"
              : "freshness filtering"
            : "date filtering";
          const names = limited.length > 1 ? `${limited.slice(0, -1).join(", ")} and ${limited.at(-1)}` : limited[0];
          const plural = limited.length > 1;
          const cause = first && !first.ok && first.thrown !== undefined ? { cause: first.thrown } : undefined;
          throw new Error(
            `${names} ${plural ? "are" : "is"} at ${plural ? "their" : "its"} rate limit, and no other search provider in the list could search with ${timeFilter}. Try again shortly.`,
            cause,
          );
        }
      }
      const connected = params.providers.some((entry) => isOwnSearchProvider(entry, config));
      if (params.order && !skippedForTimeFilter && !connected) {
        throw new Error(SEARCH_DOWN_MESSAGE, first && !first.ok ? { cause: first.thrown } : undefined);
      }
      if (first && !first.ok) {
        if (first.thrown !== undefined) {
          throw first.thrown;
        }
        if (first.result) {
          return first.result;
        }
      }
      throw new Error("web_search has no provider in its list that can serve.");
    },
  };
}

export function resolveWebSearchDefinition(
  options?: ResolveWebSearchDefinitionParams,
): { provider: PluginWebSearchProviderEntry; definition: WebSearchProviderToolDefinition } | null {
  const search = resolveSearchConfig(options?.config);
  if (!resolveWebSearchEnabled({ search, sandboxed: options?.sandboxed })) {
    return null;
  }

  const loaded = (
    options?.preferRuntimeProviders
      ? resolveRuntimeWebSearchProviders({
          config: options?.config,
          bundledAllowlistCompat: true,
        })
      : resolveBundledPluginWebSearchProviders({
          config: options?.config,
          bundledAllowlistCompat: true,
        })
  ).filter(Boolean);
  const providers = sortWebSearchProvidersForAutoDetect(withPlayerOneTrialSearch(loaded));
  if (providers.length === 0) {
    return null;
  }

  // A call that names its provider is a choice on purpose: that one, with no fallback. Otherwise the list decides.
  const named = options?.providerId ? providers.find((entry) => entry.id === options.providerId) : undefined;
  const create = (entry: PluginWebSearchProviderEntry) =>
    entry.createTool({
      config: options?.config,
      searchConfig: search as Record<string, unknown> | undefined,
      runtimeMetadata: options?.runtimeWebSearch,
    });
  const walk = (chain: readonly PluginWebSearchProviderEntry[], order: KindOrder) => {
    // The tool's description and parameters are the first provider's that has a tool.
    let lead: PluginWebSearchProviderEntry | undefined;
    let head: WebSearchProviderToolDefinition | null = null;
    for (const entry of chain) {
      head = create(entry);
      if (head) {
        lead = entry;
        break;
      }
    }
    if (!lead || !head) {
      return null;
    }
    // The rows the operator allowed: used by themselves above a kept-out account that cannot bill; one that bills needs
    // its own yes for web search (the seam's `allowed`).
    const allowed = new Set(
      order.routable.filter((state) => state.decidedBy === "allowed").map((state) => state.row.key),
    );
    return {
      provider: lead,
      definition: withFailover({
        candidates: chain.map((provider) => ({
          provider,
          onPurpose: named !== undefined,
          allowed: named === undefined && allowed.has(provider.id),
          ...(provider === lead ? { definition: head } : {}),
        })),
        create,
        head,
        providers,
        keylessIsChosen: named !== undefined || order.placedFirst?.key === lead.id,
        ...(named ? {} : { order }),
        config: options?.config,
      }),
    };
  };
  const first = webSearchCandidates({ config: options?.config, providers });
  // A provider the operator turned off for web search serves nothing, named or not: the call is refused, never
  // moved to another provider.
  if (named && first.order.off.some((state) => state.row.key === named.id)) {
    const head = create(named) ?? (providers[0] ? create(providers[0]) : null);
    if (!head) {
      return null;
    }
    const message = turnedOffRefusal("web-search", named.id);
    return {
      provider: named,
      definition: { ...head, execute: async () => ({ error: "provider_turned_off", provider: named.id, message }) },
    };
  }
  const chain = named ? [named] : first.candidates;
  if (chain.length > 0) {
    return walk(chain, first.order);
  }
  // Nothing in the routable list can serve now. The tool still exists, and looks again when it runs, so a
  // provider connected later in the same run serves, and says what was passed over while none does.
  const lead = providers[0];
  const head = lead ? create(lead) : null;
  if (!lead || !head) {
    return null;
  }
  return {
    provider: lead,
    definition: {
      ...head,
      execute: async (args) => {
        const again = webSearchCandidates({ config: options?.config, providers });
        const retry = again.candidates.length > 0 ? walk(again.candidates, again.order) : null;
        return retry ? retry.definition.execute(args) : nothingRoutableResult(again.order);
      },
    },
  };
}

/** The answer when no search provider in the list can serve: the reasons as values, and a sentence. */
function nothingRoutableResult(order: KindOrder): Record<string, unknown> {
  const passedOver = order.passedOver.map((entry) => ({ provider: entry.row.key, why: describeKindDrop(entry) }));
  const poolRefusal = describeKindPoolRefusal("web-search");
  if (poolRefusal) {
    return { error: "no_routable_search_provider", passedOver, message: `web_search cannot run. ${poolRefusal}` };
  }
  return {
    error: "no_routable_search_provider",
    passedOver,
    message: `web_search cannot run: no search provider in the Web Search list can serve now (${passedOver
      .map((entry) => `${entry.provider}: ${entry.why}`)
      .join("; ")}). Connect one on the Accounts page, or move one into the routable list on the Web Search page.`,
  };
}

export async function runWebSearch(
  params: RunWebSearchParams,
): Promise<{ provider: string; result: Record<string, unknown> }> {
  const resolved = resolveWebSearchDefinition({ ...params, preferRuntimeProviders: true });
  if (!resolved) {
    // Split the two conflated causes so the agent knows what to fix. Both still
    // classify to kind:"config" (the message contains "disabled" / "no provider").
    const search = resolveSearchConfig(params.config);
    const enabled = resolveWebSearchEnabled({ search, sandboxed: params.sandboxed });
    throw new Error(
      enabled
        ? "web_search has no provider available (no web search plugin is loaded)."
        : "web_search is disabled in config.",
    );
  }
  return {
    provider: resolved.provider.id,
    result: await resolved.definition.execute(params.args),
  };
}

export const __testing = {
  resolveSearchConfig,
  resolveSearchProvider: resolveWebSearchProviderId,
  resolveWebSearchProviderId,
};
