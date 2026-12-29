import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import { accountPlanLabel } from "../../agents/auth-profiles/accounts.js";
import { accountsModelYesCovers } from "../../agents/auth-profiles/allowed-model-account.js";
import { type CoveredAccount, coveredAccounts } from "../../agents/auth-profiles/covered-accounts.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrderForUse } from "../../agents/auth-profiles/order.js";
import {
  accountKindOfStoredProfile,
  billingPhraseOfStoredProfile,
  onlyWhenPickedRefusal,
  type OnlyWhenPickedRefusal,
} from "../../agents/auth-profiles/routability.js";
import {
  routerConnectionsOffInArc,
  routerListedProviders,
  routerRowsServedByAccounts,
} from "../../agents/auth-profiles/router-connection-rows.js";
import {
  ensureAuthProfileStore,
  getAuthProfileStoreFileStamp,
  getAuthProfileStoreGeneration,
  withAuthProfileStoreReadScope,
} from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { collectModelAvailabilityAnnotations } from "../../agents/availability-annotation.js";
import { createBatchAvailabilityEvaluator, evaluateAvailability } from "../../agents/availability/evaluate.js";
import { hasStaticProviderAuth } from "../../agents/model-auth.js";
import { billingPhraseServingKind } from "../../agents/model-billing.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { buildAllowedModelSet, modelKey, resolveThinkingDefault } from "../../agents/model-selection.js";
import { collectChatRowDecisions, collectNotRoutableAnnotations } from "../../agents/not-routable-annotation.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { isRetiredCatalogueModel } from "../../agents/providers/discovered-model-metadata.js";
import { foldEffortVariantEntries, stripEffortFromModelName } from "../../agents/providers/effort-variant-folding.js";
import { getCatalogChangeGeneration } from "../../agents/providers/events.js";
import { providersStoreRevision, readProviders } from "../../agents/providers/store.js";
import { readPoolAccountSetForDisplay } from "../../agents/routing/pools-store.js";
import { collectRoutedModelKeys } from "../../agents/routing/router.js";
import { routingStoreRevision } from "../../agents/routing/store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import type { AvailabilityVerdict } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { withoutPlanModelIdentity } from "../../canon/player-one-plans.js";
import { accountNamingKind, describeProviderAccount } from "../../canon/provider-account-subject.js";
import { selectProviderTestModel, type TestModelCandidate } from "../../canon/test-model.js";
import {
  curatedCatalogueNews,
  curatedCatalogueNewsSince,
  curatedCatalogueRevision,
  curatedRankingSources,
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  gradesOf,
  isCuratedChatUnsupported,
} from "../../catalog/curated-models.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { recordLoopHolder } from "../../infra/loop-holders.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { ErrorCodes, errorShape, formatValidationErrors, validateModelsListParams } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

function withConfiguredEffort(params: {
  entry: ModelCatalogEntry;
  cfg: PlayerOneConfig;
  catalog: ModelCatalogEntry[];
}): ModelCatalogEntry {
  return {
    ...params.entry,
    configuredEffort: resolveThinkingDefault({
      cfg: params.cfg,
      provider: params.entry.provider,
      model: params.entry.id,
      catalog: params.catalog,
    }),
  };
}

/**
 * Same canonical-curated preference as `account-test.ts`: when a router provider has rows mapped via `canonicalRef`
 * to an active curated model, rank those active curated rows using canonical cost and cost grade (without mutating
 * catalog entries) so retired unmapped rows like `claude-3-5-haiku-20241022` never receive `testModel: true`.
 * Kept local (no import of `account-test.ts`) so `models.ts` stays off the memory-provider scan graph.
 */
function selectListedTestModel(entries: readonly ModelCatalogEntry[], provider: string): ModelCatalogEntry | undefined {
  const wanted = provider.trim().toLowerCase();
  const providerEntries = entries.filter((entry) => entry.provider.toLowerCase() === wanted);
  if (providerEntries.length === 0) {
    return undefined;
  }
  const curatedCandidates: Array<TestModelCandidate & { readonly original: ModelCatalogEntry }> = [];
  for (const entry of providerEntries) {
    const ref = entry.canonicalRef?.trim();
    if (!ref) {
      continue;
    }
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash >= ref.length - 1) {
      continue;
    }
    const canonicalProvider = ref.slice(0, slash).trim().toLowerCase();
    const canonicalModelId = ref.slice(slash + 1).trim();
    if (!canonicalProvider || !canonicalModelId) {
      continue;
    }
    const rows = curatedRowsForProvider(canonicalProvider);
    if (rows.length === 0) {
      continue;
    }
    const resolvedId = curatedRowIdForSpelling(canonicalProvider, canonicalModelId) ?? canonicalModelId;
    const target = resolvedId.trim().toLowerCase();
    const curated = rows.find((row) => row.id.toLowerCase() === target);
    if (!curated) {
      continue;
    }
    const canonicalProviderGrades = gradesOf(curated).provider;
    let providerGrades: NonNullable<ModelCatalogEntry["grades"]>["provider"];
    if (canonicalProviderGrades) {
      const { powerOff: _powerOff, onPlan: _onPlan, ...rest } = canonicalProviderGrades;
      providerGrades = rest;
    }
    curatedCandidates.push({
      ...entry,
      ...((entry.costUnknown || !entry.cost) && curated.cost ? { cost: curated.cost, costUnknown: false } : {}),
      ...(entry.grades?.provider?.cost === undefined && providerGrades
        ? { grades: { ...entry.grades, provider: { ...entry.grades?.provider, ...providerGrades } } }
        : {}),
      original: entry,
    });
  }
  if (curatedCandidates.length > 0) {
    const pick = selectProviderTestModel(curatedCandidates, provider);
    if (pick) {
      return pick.original;
    }
  }
  return selectProviderTestModel(providerEntries, provider);
}

/**
 * How a model bills for chat on its active account, as `models.list` says it: the chat's model chip names a model that
 * bills per use from it, so no per-use turn is silent (T-01ba3cb8b672). Fail-open: absent when it cannot be read.
 */
function billingOf(provider: string, id: string): { billing?: string } {
  try {
    return { billing: billingPhraseServingKind(provider, "chat", id) };
  } catch {
    return {};
  }
}

/** The accounts allowing the model for chat covers, for a model that bills and waits for its own yes. */
function allowAccountsOf(
  store: AuthProfileStore | undefined,
  provider: string,
  modelId: string,
): { allowAccounts?: CoveredAccount[] } {
  try {
    const rowPhrase = () => billingPhraseServingKind(provider, "chat", modelId);
    const ids = store ? accountsModelYesCovers(store, { provider, kind: "chat", modelId, rowPhrase }) : [];
    return store && ids.length > 0 ? { allowAccounts: coveredAccounts(store, ids, modelId) } : {};
  } catch {
    // The write asks again on the store itself: without the accounts here it refuses, and nothing bills.
    return {};
  }
}

const MODELS_LIST_CACHE_TTL_MS = 5_000;

type ModelsListPayload = ReturnType<typeof listModels>;

type WireModelVerdict = Pick<
  AvailabilityVerdict,
  "automatic" | "pickable" | "enabled" | "canBill" | "billingPhrase" | "reason" | "explanation" | "retryAt"
>;

export type WireModelServedBy = {
  profileId: string;
  label: string;
  billing: BillingPhrase;
  /** The plan that serves the model ("Claude Max 20x"), when its provider or its router says which. */
  plan?: string;
};

export type WireModelServingRefusal = {
  code: "only_when_picked";
  message: string;
  placedLabel?: string;
  keptOutLabel?: string;
};

/**
 * Operator-facing label for an account in the model picker: operator name first, then plain credential kind
 * ("sign-in", "API key", or "included"), with ` · via <router>` for virtual accounts. Never falls back to an email
 * or a raw profile id suffix (such as a UUID or `:default`).
 */
function servingAccountLabel(store: AuthProfileStore, profileId: string): string {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const explicitName = authProfileDisplayName(credential);
  const viaLabel = isVirtualAccountCredential(credential) ? credential.via.label : undefined;
  const accountKind = accountNamingKind(accountKindOfStoredProfile(store, profileId), credential);
  return describeProviderAccount({
    profileId,
    ...(credential ? { provider: credential.provider } : {}),
    ...(explicitName ? { accountName: explicitName } : {}),
    ...(accountKind ? { accountKind } : {}),
    ...(viaLabel ? { viaLabel } : {}),
  }).subject;
}

function formatServingRefusal(store: AuthProfileStore, refusal: OnlyWhenPickedRefusal): WireModelServingRefusal {
  const placedId = (refusal.namedPlaced ?? refusal.placed)[0];
  const keptOutId = (refusal.namedKeptOut ?? refusal.keptOut)[0];
  const placedLabel = placedId ? servingAccountLabel(store, placedId) : undefined;
  const keptOutLabel = keptOutId ? servingAccountLabel(store, keptOutId) : undefined;
  const why = placedId
    ? accountUseRefusal(store, placedId)
      ? `${placedLabel ?? "Your default account"} is switched off in Arc.`
      : `${placedLabel ?? "Your default account"} can't serve this right now.`
    : undefined;
  const message = !keptOutId
    ? why
      ? `${why} Other accounts are used for chat only when you pick them, so Arc won't fall back to them.`
      : "No account in this chat's account pool is set to serve chat automatically, so Arc won't fall back to accounts that are used only when you pick them."
    : `${why ? `${why} ` : ""}${keptOutLabel ?? "The remaining account"} is used for chat only when you pick it.`;
  return {
    code: "only_when_picked",
    message,
    ...(placedLabel ? { placedLabel } : {}),
    ...(keptOutLabel ? { keptOutLabel } : {}),
  };
}

/**
 * Which account will answer `(provider, modelId)` in a chat using `poolId`, asked of the exact same #1049 order and
 * partition (`resolveAuthProfileOrderForUse` + `partitionRoutableProfiles` + `onlyWhenPickedRefusal`) that chat turns
 * run (T-1207). No second decider.
 */
function resolveChatServingAccount(params: {
  store: AuthProfileStore | undefined;
  cfg: PlayerOneConfig;
  provider: string;
  modelId: string;
  poolId?: string;
  verdictEnabled: boolean;
  now: number;
}): { servedBy?: WireModelServedBy; servingRefusal?: WireModelServingRefusal } {
  if (!params.verdictEnabled || !params.store) {
    return {};
  }
  const store = params.store;
  try {
    const accountOrder = resolveAuthProfileOrderForUse({
      cfg: params.cfg,
      store,
      provider: params.provider,
      modelId: params.modelId,
      routableFor: "chat",
      ...(params.poolId ? { poolId: params.poolId } : {}),
      now: params.now,
    });
    if (accountOrder.order.length === 0 && accountOrder.onlyWhenPicked) {
      return { servingRefusal: formatServingRefusal(store, accountOrder.onlyWhenPicked) };
    }
    const hasAvailable = accountOrder.order.some(
      (id) => !isProfileUnavailableForModel(store, id, params.modelId, params.now),
    );
    if (!hasAvailable) {
      // Every placed/routable account is currently unavailable (operator-disabled or cooling). Ask the #1049 decider
      // against the remaining usable kept-out accounts so the picker refuses fallback rather than showing an
      // unavailable account as live or silently falling back to an only-when-picked key.
      const usableKeptOut = (accountOrder.keptOut ?? []).filter(
        (id) => !isProfileUnavailableForModel(store, id, params.modelId, params.now),
      );
      if (usableKeptOut.length > 0) {
        const refusal = onlyWhenPickedRefusal({
          store,
          provider: params.provider,
          kind: "chat",
          modelId: params.modelId,
          keptOut: usableKeptOut,
          visibleAccounts: () => readPoolAccountSetForDisplay(params.poolId),
        });
        if (refusal) {
          return { servingRefusal: formatServingRefusal(store, refusal) };
        }
      }
    }
    const profileId = accountOrder.order.find(
      (id) => !isOperatorDisableActive(store.operatorDisabled?.[id], params.now) && Boolean(store.profiles?.[id]),
    );
    if (!profileId) {
      return {};
    }
    const plan = accountPlanLabel(store, profileId)?.trim();
    return {
      servedBy: {
        ...(plan ? { plan } : {}),
        profileId,
        label: servingAccountLabel(store, profileId),
        billing: billingPhraseOfStoredProfile(store, profileId, params.modelId, params.provider),
      },
    };
  } catch {
    return {};
  }
}

function toWireModelVerdict(verdict: AvailabilityVerdict): WireModelVerdict {
  return {
    automatic: verdict.automatic,
    pickable: verdict.pickable,
    enabled: verdict.enabled,
    canBill: verdict.canBill,
    billingPhrase: verdict.billingPhrase,
    reason: verdict.reason,
    explanation: verdict.explanation,
    ...(verdict.retryAt !== undefined ? { retryAt: verdict.retryAt } : {}),
  };
}

type ModelsListCacheEntry = {
  catalog: ModelCatalogEntry[];
  cfg: PlayerOneConfig;
  agentDir: string;
  poolId: string | undefined;
  catalogueRevision: number;
  catalogChangeGeneration: number;
  routingRevision: number;
  providersRevision: number;
  authGeneration: number;
  authFileStamp: string;
  expiresAtMs: number;
  payload: ModelsListPayload;
};

type ModelsListCacheState = {
  entry: ModelsListCacheEntry | null;
  buildCount: number;
};

function modelsListCache(): ModelsListCacheState {
  return resolveGlobalSingleton<ModelsListCacheState>(Symbol.for("player-one.gateway.models-list-cache"), () => ({
    entry: null,
    buildCount: 0,
  }));
}

/** Test helper: drop the cached `models.list` payload and reset its build counter. */
export function clearModelsListCacheForTests(): void {
  const cache = modelsListCache();
  cache.entry = null;
  cache.buildCount = 0;
}

/** Test/diagnostic helper: how many times the `models.list` payload was built. */
export function getModelsListCacheBuildCountForTests(): number {
  return modelsListCache().buildCount;
}

/**
 * Earliest future availability recovery deadline in the payload, so a cached
 * cooled/unavailable annotation never outlives its own `until` timestamp.
 */
function earliestAvailabilityUntil(payload: ModelsListPayload, now: number): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const model of payload.models) {
    const until = model.availability?.until;
    if (typeof until === "number" && Number.isFinite(until) && until > now && until < earliest) {
      earliest = until;
    }
    const retryAt = model.verdict?.retryAt;
    if (typeof retryAt === "number" && Number.isFinite(retryAt) && retryAt > now && retryAt < earliest) {
      earliest = retryAt;
    }
  }
  return earliest;
}

/** The models.list payload for the catalogue in hand: synchronous, so one read scope covers it. */
function listModels(catalog: ModelCatalogEntry[], cfg: PlayerOneConfig, agentDir: string, poolId?: string) {
  const { allowedCatalog } = buildAllowedModelSet({
    cfg,
    catalog,
  });
  // A router connection's own row that a synced account in a real service serves is left out: that account lists
  // the model from its service (Option A, D-1203). Rows no such account serves stay. Fail-open: hides nothing.
  // A connection whose plain pool reaches an account off in Arc lists none of its own rows (Use in Arc 03 row 7).
  // A router's row for an id the catalogue retired (superseded, removed or paused) is left out too: routers keep
  // listing ids Arc has dropped. Display only: the row stays registered, so pins and routing are unchanged.
  const storedProviders = (() => {
    try {
      return readProviders();
    } catch {
      return [];
    }
  })();
  const { authStore, servedByAccounts, connectionsOff, routerProviders } = (() => {
    try {
      const store = ensureAuthProfileStore(agentDir);
      return {
        authStore: store,
        servedByAccounts: routerRowsServedByAccounts(store),
        connectionsOff: routerConnectionsOffInArc(store),
        routerProviders: routerListedProviders(store, storedProviders),
      };
    } catch {
      return {
        authStore: undefined as AuthProfileStore | undefined,
        servedByAccounts: new Map<string, Set<string>>(),
        connectionsOff: new Set<string>(),
        routerProviders: routerListedProviders(undefined, storedProviders),
      };
    }
  })();
  const allowed = allowedCatalog.length > 0 ? allowedCatalog : catalog;
  const base = allowed.filter((entry) => {
    const provider = normalizeProviderIdForAuth(entry.provider);
    if (connectionsOff.has(provider) || servedByAccounts.get(provider)?.has(entry.id.toLowerCase())) {
      return false;
    }
    const isRouterRow = routerProviders.has(provider) || entry.mappingStatus !== undefined;
    return !(isRouterRow && isRetiredCatalogueModel(entry.provider, entry.id));
  });
  // Annotate reachability-by-routing so pickers can show "manual only" on
  // models excluded from every chain (#181). Fail-open: if the routing
  // store is unavailable the field is simply absent — the list itself must
  // never break over an annotation. Copies, never mutates: catalogue
  // entries are shared cached objects.
  const routedKeys = (() => {
    try {
      return collectRoutedModelKeys(cfg);
    } catch {
      return null;
    }
  })();
  // Sibling availability annotation (operator ruling 23): why an entry is
  // not freely choosable, at the level the reason lives (model ignored /
  // account disabled / cooled-until), joined from the three domain stores.
  // Same safety contract as `routed`: additive field, fail-open absent,
  // copies never mutate shared catalog entries.
  const availabilityFor = collectModelAvailabilityAnnotations();
  // Which providers' accounts are all kept out of automatic use: the model
  // stays selectable and serves when chosen on purpose, but Player One
  // never picks it by itself (routable model lists plan, phase 1).
  const notRoutableFor = collectNotRoutableAnnotations();
  // How each row bills and the level that decided it (the routing experience): every row says both.
  const decisionFor = collectChatRowDecisions();
  const connectedByProvider = new Map<string, boolean>();
  for (const entry of base) {
    if (connectedByProvider.has(entry.provider)) {
      continue;
    }
    try {
      connectedByProvider.set(entry.provider, hasStaticProviderAuth({ provider: entry.provider, cfg, agentDir }));
    } catch {
      connectedByProvider.set(entry.provider, false);
    }
  }
  // The connectivity-test pick is a catalogue DERIVATION, stamped per
  // provider so clients read a verdict off the wire instead of keeping a
  // copy of the logic (#500 operator ruling: lowest cost, quickest, text
  // able, no hardcoding). Same safety contract as `routed`: additive,
  // fail-open absent, copies never mutate shared catalog entries.
  const testModelByProvider = (() => {
    try {
      const picks = new Map<string, string>();
      for (const provider of new Set(base.map((entry) => entry.provider))) {
        const pick = selectListedTestModel(base, provider);
        if (pick) {
          picks.set(provider, pick.id);
        }
      }
      return picks;
    } catch {
      return null;
    }
  })();
  const now = Date.now();
  const evaluateVerdict = createBatchAvailabilityEvaluator({
    kind: "chat",
    ...(poolId ? { poolId } : {}),
    caller: "operator",
    now,
    deps: { agentDir },
  });
  const annotated = base.map((entry) => {
    const availability = availabilityFor(entry.provider, entry.id);
    const notRoutable = notRoutableFor(entry.provider, entry.id);
    const decision = decisionFor(entry.provider, entry.id, {
      off: availability?.state === "unavailable" && availability.source === "operator",
    });
    const cleanEntryName = stripEffortFromModelName(entry.name);
    const fullVerdict = evaluateVerdict({ provider: entry.provider, model: entry.id }, cleanEntryName);
    const { servedBy, servingRefusal } = resolveChatServingAccount({
      store: authStore,
      cfg,
      provider: entry.provider,
      modelId: entry.id,
      poolId,
      verdictEnabled: fullVerdict.enabled,
      now,
    });
    const rawVerdict = toWireModelVerdict(fullVerdict);
    const verdict: WireModelVerdict = servingRefusal
      ? {
          ...rawVerdict,
          automatic: false,
          pickable: false,
          explanation: servingRefusal.message,
        }
      : rawVerdict;
    return {
      // A Player One AI plan row shows nothing that names or prices its real model (trust review of #782, P1-1).
      ...withoutPlanModelIdentity(withConfiguredEffort({ entry: { ...entry, name: cleanEntryName }, cfg, catalog })),
      connected: connectedByProvider.get(entry.provider) ?? false,
      ...(routedKeys ? { routed: routedKeys.has(modelKey(entry.provider, entry.id)) } : {}),
      ...(availability ? { availability } : {}),
      ...(notRoutable ? { notRoutable } : {}),
      billing: servedBy?.billing ?? decision.billing,
      decidedBy: decision.decidedBy,
      ...allowAccountsOf(authStore, entry.provider, entry.id),
      verdict,
      off: !verdict.enabled,
      ...(servedBy ? { servedBy } : {}),
      ...(servingRefusal ? { servingRefusal } : {}),
      // Whether the row is a chat model: an image generator, a decision model or another specialist the catalogue
      // grades out of chat (`capabilities.chat: "unsupported"`) is not, and no page lists it as one.
      chatCapable: entry.capabilities?.chat !== "unsupported" && !isCuratedChatUnsupported(entry.provider, entry.id),
      ...(testModelByProvider?.get(entry.provider) === entry.id ? { testModel: true } : {}),
    };
  });
  // Fold effort-suffixed siblings within the same (provider, upstream) group into one display row with Option A
  // effort-to-id mapping; every underlying id stays registered so saved pins/routes/rules keep resolving.
  const { folded: models } = foldEffortVariantEntries(annotated);
  return { models };
}

function listModelsCached(catalog: ModelCatalogEntry[], poolId?: string): ModelsListPayload {
  const cache = modelsListCache();
  const cfg = loadConfig();
  const agentDir = resolvePlayerOneCodingAgentDir();
  const now = Date.now();
  const catalogueRevision = curatedCatalogueRevision();
  const catalogChangeGeneration = getCatalogChangeGeneration();
  const routingRevision = routingStoreRevision();
  const providersRevision = providersStoreRevision();
  const authGeneration = getAuthProfileStoreGeneration();
  const authFileStamp = getAuthProfileStoreFileStamp(agentDir, now);
  const cached = cache.entry;
  if (
    cached &&
    authFileStamp !== undefined &&
    now < cached.expiresAtMs &&
    cached.catalog === catalog &&
    cached.cfg === cfg &&
    cached.agentDir === agentDir &&
    cached.poolId === poolId &&
    cached.catalogueRevision === catalogueRevision &&
    cached.catalogChangeGeneration === catalogChangeGeneration &&
    cached.routingRevision === routingRevision &&
    cached.providersRevision === providersRevision &&
    cached.authGeneration === authGeneration &&
    cached.authFileStamp === authFileStamp
  ) {
    return cached.payload;
  }
  const startedAt = Date.now();
  // Everything below is synchronous and asks the accounts store per provider and per row: one store for the
  // whole list (whole-scan audit, row 14).
  const payload = withAuthProfileStoreReadScope(() => listModels(catalog, cfg, agentDir, poolId));
  const finishedAt = Date.now();
  recordLoopHolder("rpc:models.list", finishedAt - startedAt);
  cache.buildCount += 1;
  if (authFileStamp !== undefined) {
    const expiresAtMs = Math.min(finishedAt + MODELS_LIST_CACHE_TTL_MS, earliestAvailabilityUntil(payload, finishedAt));
    cache.entry = {
      catalog,
      cfg,
      agentDir,
      poolId,
      catalogueRevision: curatedCatalogueRevision(),
      catalogChangeGeneration: getCatalogChangeGeneration(),
      routingRevision: routingStoreRevision(),
      providersRevision: providersStoreRevision(),
      authGeneration: getAuthProfileStoreGeneration(),
      authFileStamp,
      expiresAtMs,
      payload,
    };
  } else {
    cache.entry = null;
  }
  return payload;
}

export const modelsHandlers: GatewayRequestHandlers = {
  "models.list": async ({ params, respond, context }) => {
    if (!validateModelsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid models.list params: ${formatValidationErrors(validateModelsListParams.errors)}`,
        ),
      );
      return;
    }
    try {
      const catalog = await context.loadGatewayModelCatalog();
      const poolId =
        typeof (params as { poolId?: unknown } | undefined)?.poolId === "string"
          ? (params as { poolId: string }).poolId.trim() || undefined
          : undefined;
      const listed = listModelsCached(catalog, poolId);
      respond(true, listed, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The model catalogue's revision and its news (Markdown, or null), so the
  // home page can show news once per revision. `since` is the revision whose
  // news the operator last saw: `items` is every news item published after it,
  // newest first and capped, so an instance that jumped several revisions still
  // shows what it skipped. Tiny and uncached: it reads the catalogue in hand,
  // so a refresh that changed only the news shows at once.
  "models.news": ({ params, respond }) => {
    const since = (params as { since?: unknown } | undefined)?.since;
    const lastSeen = typeof since === "number" && Number.isFinite(since) ? since : 0;
    respond(true, { ...curatedCatalogueNews(), items: curatedCatalogueNewsSince(lastSeen).items }, undefined);
  },

  // The sources the catalogue's grades come from, with the credit each licence
  // asks for, for the model card's Sources line. Tiny and uncached, as
  // models.news: it reads the catalogue in hand.
  "models.rankingSources": ({ respond }) => {
    respond(true, { sources: curatedRankingSources() }, undefined);
  },

  // Single-model lookup: returns one catalogue entry's display metadata for a
  // given provider+id, so a UI surface that only needs to show the CURRENT model
  // (the composer model chip / context gauge) doesn't have to pull the whole
  // ~120 KB catalogue. Reuses the same in-process cached catalogue as models.list
  // -- a hit never rebuilds it. Responds `{ model: null }` for an unknown id
  // (never an error) so a stale/renamed id degrades gracefully.
  "models.get": async ({ params, respond, context }) => {
    const p = (params ?? {}) as { provider?: unknown; id?: unknown; poolId?: unknown };
    const provider = typeof p.provider === "string" ? p.provider.trim() : "";
    const id = typeof p.id === "string" ? p.id.trim() : "";
    const poolId = typeof p.poolId === "string" ? p.poolId.trim() || undefined : undefined;
    if (!provider || !id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "models.get requires non-empty provider and id"),
      );
      return;
    }
    try {
      const catalog = await context.loadGatewayModelCatalog();
      const cfg = loadConfig();
      const agentDir = resolvePlayerOneCodingAgentDir();
      const entry = catalog.find((e) => e.provider === provider && e.id === id);
      const model = entry
        ? withAuthProfileStoreReadScope(() => {
            const now = Date.now();
            const authStore = (() => {
              try {
                return ensureAuthProfileStore(agentDir);
              } catch {
                return undefined;
              }
            })();
            const sameProvider = catalog.filter((e) => e.provider === provider);
            const { groupByMemberKey } = foldEffortVariantEntries(sameProvider);
            const foldedGroup = groupByMemberKey.get(`${provider.toLowerCase()}::${id.toLowerCase()}`);
            const cleanName = foldedGroup?.name ?? stripEffortFromModelName(entry.name);
            const fullVerdict = evaluateAvailability(
              {
                kind: "chat",
                modelRef: { provider, model: id },
                ...(poolId ? { poolId } : {}),
                caller: "operator",
                now,
              },
              { modelLabel: cleanName, agentDir },
            );
            const { servedBy, servingRefusal } = resolveChatServingAccount({
              store: authStore,
              cfg,
              provider,
              modelId: id,
              poolId,
              verdictEnabled: fullVerdict.enabled,
              now,
            });
            const rawVerdict = toWireModelVerdict(fullVerdict);
            const verdict: WireModelVerdict = servingRefusal
              ? {
                  ...rawVerdict,
                  automatic: false,
                  pickable: false,
                  explanation: servingRefusal.message,
                }
              : rawVerdict;
            const baseEntry: ModelCatalogEntry = {
              ...entry,
              name: cleanName,
              ...(foldedGroup?.effort ? { effort: foldedGroup.effort } : {}),
              ...(foldedGroup?.effortVariants ? { effortVariants: foldedGroup.effortVariants } : {}),
              ...(foldedGroup?.foldedIds ? { foldedIds: foldedGroup.foldedIds } : {}),
            };
            const fallbackBilling = billingOf(provider, id);
            return {
              ...withoutPlanModelIdentity(withConfiguredEffort({ entry: baseEntry, cfg, catalog })),
              ...(servedBy ? { billing: servedBy.billing } : fallbackBilling),
              verdict,
              off: !verdict.enabled,
              ...(servedBy ? { servedBy } : {}),
              ...(servingRefusal ? { servingRefusal } : {}),
            };
          })
        : null;
      respond(true, { model }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
