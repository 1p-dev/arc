import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { catalogGrades, type ModelCatalogEntry } from "../../agents/model-catalog.js";
import { buildAllowedModelSet } from "../../agents/model-selection.js";
import { checkProviderAddress } from "../../agents/providers/account-test/address.js";
import { accountProviderFamily, testChatAccount } from "../../agents/providers/account-test/chat.js";
import { ACCOUNT_TEST_DEADLINE_MS, type AccountTestResult } from "../../agents/providers/account-test/contract.js";
import { findProviderOwnTest } from "../../agents/providers/account-test/own-tests.js";
import { runAccountTest } from "../../agents/providers/account-test/run.js";
import { splitCanonicalRef } from "../../agents/providers/discovered-model-metadata.js";
import { getKnownProvider, officialProviderEndpoints } from "../../agents/providers/known-providers.js";
import { connectionProviderName } from "../../agents/providers/provider-access-message.js";
import {
  providerAccessStatus,
  providerEndpoint,
  resolveAccountConnection,
} from "../../agents/providers/provider-access.js";
import { accountListsModel } from "../../agents/providers/router-account-lists.js";
import { setCachedRouterCapabilities } from "../../agents/providers/router-capabilities.js";
import { filterSameOriginWireBaseUrls } from "../../agents/providers/router-origin-guard.js";
import { fixedOriginUrlKey } from "../../agents/providers/sign-in-destination.js";
import { OUTSIDE_ANY_TURN } from "../../agents/turn-use-scope.js";
import {
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  resolvePlayerOneVoiceProxyConfig,
} from "../../canon/player-one-voice.js";
import { selectProviderTestModel, type TestModelCandidate } from "../../canon/test-model.js";
import type { CuratedModel } from "../../catalog/catalogue-format.js";
import {
  curatedProviderFileId,
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  gradesOf,
} from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolvePlayerOneVoiceProxyConnection } from "../../media-understanding/player-one-voice-provider.js";
import { testMemoryAccount } from "../../memory-providers/accounts/test.js";
import { isMemoryProviderId } from "../../memory-providers/types.js";
import { probeProviderRouterCapabilities, resolveProviderWireBaseUrls } from "../../plugins/provider-runtime.js";
import { resolveRouterPluginScopeForCapability } from "../../plugins/providers.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("account-test");

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A provider id as the stores spell one: it also goes into the journal line, so nothing else is let in. */
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** An account id: an auth-profile id (`brave:default`) or a memory account's id (`fold-cloud:<uuid>`). */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;

/**
 * The provider's cheapest chat row, as `models.list` stamps it for the page
 * (canon test-model.ts), under the provider's id or, for Google AI Studio,
 * either of its two ids.
 */
function chatModelFor(catalog: ModelCatalogEntry[], provider: string): { provider: string; model: string } | undefined {
  const family = accountProviderFamily(provider);
  const ids = family === "google-ai-studio" ? [provider, "google", "gemini"] : [provider];
  for (const id of ids) {
    const pick = selectCatalogTestModel(catalog, id);
    if (pick) {
      return { provider: pick.provider, model: pick.id };
    }
  }
  return undefined;
}

/** Resolve a router catalog entry's canonicalRef to an active curated model row (Display/Test only). */
function canonicalCuratedRowFor(entry: ModelCatalogEntry): CuratedModel | undefined {
  if (!entry.canonicalRef) {
    return undefined;
  }
  const parsed = splitCanonicalRef(entry.canonicalRef);
  if (!parsed) {
    return undefined;
  }
  const rows = curatedRowsForProvider(parsed.provider);
  if (rows.length === 0) {
    return undefined;
  }
  const canonicalId = curatedRowIdForSpelling(parsed.provider, parsed.modelId) ?? parsed.modelId;
  const target = canonicalId.trim().toLowerCase();
  return rows.find((row) => row.id.toLowerCase() === target);
}

/**
 * Pick one test model for a provider from catalog entries: when any row maps via `canonicalRef` to a current curated
 * canonical model, prefer those active curated rows (supplying the canonical model's known cost and grades for ranking
 * only, never mutating catalog rows) so retired unmapped router rows like `claude-3-5-haiku-20241022` never beat
 * active cheapest models such as `claude-haiku-5-5` or `gpt-6-luna`. Falls back to all rows for the provider when
 * nothing maps to the curated catalogue (direct providers and local-only routers).
 */
function selectCatalogTestModel<T extends ModelCatalogEntry>(entries: readonly T[], provider: string): T | undefined {
  const wanted = provider.trim().toLowerCase();
  const providerEntries = entries.filter((entry) => entry.provider.toLowerCase() === wanted);
  if (providerEntries.length === 0) {
    return undefined;
  }
  const curatedCandidates: Array<TestModelCandidate & { readonly original: T }> = [];
  for (const entry of providerEntries) {
    const curated = canonicalCuratedRowFor(entry);
    if (!curated) {
      continue;
    }
    const canonicalGrades = catalogGrades(gradesOf(curated));
    curatedCandidates.push({
      ...entry,
      ...((entry.costUnknown || !entry.cost) && curated.cost ? { cost: curated.cost, costUnknown: false } : {}),
      ...(entry.grades?.provider?.cost === undefined && canonicalGrades
        ? {
            grades: {
              ...entry.grades,
              ...(canonicalGrades.provider
                ? { provider: { ...entry.grades?.provider, ...canonicalGrades.provider } }
                : {}),
              ...(!entry.grades?.global && canonicalGrades.global ? { global: canonicalGrades.global } : {}),
            },
          }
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

/** Pick one test model from a derived router account's own served entries. */
function selectDerivedRouterTestModel(
  entries: ModelCatalogEntry[],
  served: ReadonlySet<string>,
  provider: string,
): { provider: string; model: string } | undefined {
  const servedEntries = entries.filter((entry) => served.has(entry.id));
  const pick = selectCatalogTestModel(servedEntries, provider);
  return pick ? { provider: pick.provider, model: pick.id } : undefined;
}

/**
 * The cheapest chat row served by one virtual account (`<provider>:via:<adapter>:<prefix>`),
 * filtered strictly to `servedModels` so the test always targets a model this account serves.
 */
function chatModelForVirtualAccount(params: {
  listed: ModelCatalogEntry[];
  catalog: ModelCatalogEntry[];
  provider: string;
  servedModels: readonly string[];
}): { provider: string; model: string } | undefined {
  if (params.servedModels.length === 0) {
    return undefined;
  }
  const served = new Set(params.servedModels);
  return (
    selectDerivedRouterTestModel(params.listed, served, params.provider) ??
    selectDerivedRouterTestModel(params.catalog, served, params.provider)
  );
}

/** One line per test, for the journal: never a key, never the provider's words. */
function logResult(result: AccountTestResult): void {
  log.info(
    `evt=account-test provider=${result.provider} via=${result.via} ok=${result.ok} reason=${result.reason ?? "none"} ms=${result.latencyMs}`,
  );
}

/**
 * `providers.testAccount`: Test on the Accounts page, for every account it
 * lists. The provider decides how its account is tested (account-test/
 * contract.ts): a chat with its cheapest model, its own check, or whether its
 * address answers, and the answer says which ran. A failed test is an answer
 * (`result.ok: false`), never an error. Write scope, because a test can spend
 * a request.
 *
 * `account` is the auth-profile id of an AI account, or a memory account's id
 * for a memory provider (`fold-cloud`, `fold-community`). Without it the
 * account the provider access seam would choose now is tested (the Web Search
 * page's rows and the agents' `providers` tool name only the provider), else
 * its first stored account; a provider with no stored account (a local
 * endpoint that runs with no key) gets the chat test unpinned, else the
 * address check.
 */
export const accountTestHandlers: GatewayRequestHandlers = {
  "providers.testAccount": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may test provider accounts."),
      );
      return;
    }
    const provider = requiredString(params.provider);
    const account = requiredString(params.account) || undefined;
    if (!PROVIDER_ID.test(provider)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount needs a provider id"));
      return;
    }
    if (account !== undefined && !ACCOUNT_ID.test(account)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount account is not an account id"),
      );
      return;
    }
    try {
      if (isMemoryProviderId(provider)) {
        if (!account) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount needs account"));
          return;
        }
        const result = await testMemoryAccount({ provider, id: account });
        logResult(result);
        respond(true, { result }, undefined);
        return;
      }

      const store = loadAuthProfileStoreForRuntime();
      const named = account ? store.profiles[account] : undefined;
      if (account && (!named || accountProviderFamily(named.provider) !== accountProviderFamily(provider))) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "providers.testAccount account does not belong to provider"),
        );
        return;
      }
      const cfg = loadConfig();
      const agentDir = resolvePlayerOneCodingAgentDir();
      // A caller that names no account (a kind page's provider row, an agent naming only the provider) tests the
      // account the provider access seam would hand a call now, else the provider's first stored account (a sign-in,
      // one switched off), so a test is always pinned to one account whose secrets it strikes out. Only a provider
      // with no stored account at all (a local endpoint that runs with no key) is tested unpinned.
      // Test is the operator's, for no turn (T-1207).
      const serving = account
        ? undefined
        : providerAccessStatus({ provider, cfg, agentDir, turnContext: OUTSIDE_ANY_TURN });
      const proxyVoice =
        provider.trim().toLowerCase() === PLAYER_ONE_VOICE_PROVIDER_ID && resolvePlayerOneVoiceProxyConfig().configured;
      const tested =
        account ??
        (serving?.ok ? serving.profileId : undefined) ??
        (proxyVoice ? PLAYER_ONE_VOICE_PROFILE_ID : listProfilesForProvider(store, provider).at(0));
      const credential = tested ? store.profiles[tested] : undefined;
      const catalog = await context.loadGatewayModelCatalog();
      // The rows the page lists (models.list), so the test talks to a model the operator can see.
      const { allowedCatalog } = buildAllowedModelSet({ cfg, catalog });
      const listed = allowedCatalog.length > 0 ? allowedCatalog : catalog;
      // Without the models this account's own list lacks; an account with no list offers them all.
      const offered = tested ? listed.filter((entry) => accountListsModel(tested, entry.id) !== false) : listed;
      const isVirtual = isVirtualAccountCredential(credential);
      const derivedChatModel =
        isVirtual && tested
          ? chatModelForVirtualAccount({
              listed,
              catalog,
              provider,
              servedModels: credential.servedModels,
            })
          : undefined;
      if (isVirtual && tested && !derivedChatModel) {
        const result: AccountTestResult = {
          ok: false,
          provider,
          account: tested,
          via: "chat",
          method: `Tested this ${connectionProviderName(provider)} account`,
          latencyMs: 0,
          reason: "unavailable",
          message: "This account lists no models on the router.",
        };
        logResult(result);
        respond(true, { result }, undefined);
        return;
      }
      const result = await runAccountTest(
        { provider, ...(tested ? { account: tested } : {}) },
        {
          chatModel: (id) => (isVirtual ? derivedChatModel : chatModelFor(offered, id)),
          chatTest: ({ provider: modelProvider, model }) =>
            testChatAccount({ provider, modelProvider, model, profileId: tested, credential }),
          ownTest: (id) => findProviderOwnTest(id, cfg),
          connection: (id, profileId) =>
            id.trim().toLowerCase() === PLAYER_ONE_VOICE_PROVIDER_ID && resolvePlayerOneVoiceProxyConfig().configured
              ? resolvePlayerOneVoiceProxyConnection()
              : resolveAccountConnection({ provider: id, profileId, cfg, agentDir }),
          address: (id, signal) => checkProviderAddress(providerEndpoint(id), { signal }),
          ...(isVirtual
            ? {}
            : {
                routerProbe: async (id, accountId) => {
                  const baseUrl = providerEndpoint(id);
                  if (!baseUrl) {
                    return undefined;
                  }
                  // Core decides ownership before resolving any account key so a curated,
                  // bundled, or operator provider's apiKey can never reach an untrusted hook.
                  const probeScope = resolveRouterPluginScopeForCapability({
                    provider: id,
                    capability: "probeRouterCapabilities",
                    config: cfg,
                  });
                  if (!probeScope || probeScope.pluginIds.length === 0) {
                    return undefined;
                  }
                  const hasTrustedProbeOwner =
                    probeScope.bundledIds.length > 0 || (probeScope.operatorIds?.length ?? 0) > 0;
                  if ((probeScope.bundledOnly || curatedProviderFileId(id) !== undefined) && !hasTrustedProbeOwner) {
                    return undefined;
                  }
                  const access = accountId
                    ? await resolveAccountConnection({ provider: id, profileId: accountId, cfg, agentDir })
                    : undefined;
                  const resolvedBaseUrl = (access?.ok ? access.baseUrl : undefined) ?? baseUrl;
                  const known = getKnownProvider(id);
                  if (known?.fixedOrigin) {
                    const allowed = new Set(
                      officialProviderEndpoints(known.id)
                        .map((url) => fixedOriginUrlKey(url))
                        .filter((entry): entry is string => entry !== undefined),
                    );
                    const resolvedKey = fixedOriginUrlKey(resolvedBaseUrl.trim());
                    if (!resolvedKey || !allowed.has(resolvedKey)) {
                      return undefined;
                    }
                  }
                  const wireBaseUrls = filterSameOriginWireBaseUrls(
                    resolvedBaseUrl,
                    resolveProviderWireBaseUrls({
                      provider: id,
                      baseUrl: resolvedBaseUrl,
                      config: cfg,
                    }),
                  );
                  if (known?.fixedOrigin && (!wireBaseUrls || Object.keys(wireBaseUrls).length === 0)) {
                    return undefined;
                  }
                  const report = await probeProviderRouterCapabilities({
                    provider: id,
                    config: cfg,
                    context: {
                      provider: id,
                      baseUrl: resolvedBaseUrl,
                      ...(access?.ok ? { apiKey: access.apiKey } : {}), // secret-scan-ok: resolved account key passed to router probe
                      ...(accountId ? { accountId } : {}),
                      ...(wireBaseUrls ? { wireBaseUrls } : {}),
                      timeoutMs: ACCOUNT_TEST_DEADLINE_MS,
                    },
                  });
                  if (report) {
                    setCachedRouterCapabilities(id, report, accountId);
                  }
                  return report;
                },
              }),
          now: () => Date.now(),
          deadlineMs: ACCOUNT_TEST_DEADLINE_MS,
        },
      );
      logResult(result);
      respond(true, { result }, undefined);
    } catch (error) {
      if (error instanceof FoldSourcesError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          redactSensitiveText(error instanceof Error ? error.message : String(error), { mode: "tools" }),
        ),
      );
    }
  },
};
