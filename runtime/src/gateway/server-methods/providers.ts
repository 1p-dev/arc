import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  deleteAuthProfilesForProvider,
  setAuthProfileOrder,
  upsertAuthProfileWithLock,
} from "../../agents/auth-profiles.js";
import { clearAccountPlace, setAccountPlace } from "../../agents/auth-profiles/account-place.js";
import {
  authProfileDisplayName,
  PROVIDER_ACCOUNT_NAME_MAX_LENGTH,
  withAuthProfileDisplayName,
} from "../../agents/auth-profiles/accounts.js";
import { handleMigrateProviderFromEnv } from "../../agents/auth-profiles/migrate-from-env.js";
import { clearOperatorDisable, setOperatorDisable } from "../../agents/auth-profiles/operator-disable.js";
import { updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { amazonBedrockConnectionProblem } from "../../agents/providers/bedrock-connection.js";
import { discoverProviderModels } from "../../agents/providers/discover.js";
import {
  clearProviderDiscoveryBackoff,
  refreshProviderDiscovery,
  resolveProviderApiKeyFromAuthStore,
} from "../../agents/providers/discovery-cache.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
  validateKimiProviderCredential,
} from "../../agents/providers/kimi-credential-validation.js";
import {
  getKnownProvider,
  type KnownProviderCard,
  knownProvidersWithoutPlugin,
} from "../../agents/providers/known-providers.js";
import { probeProviderConnection } from "../../agents/providers/probe.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "../../agents/providers/provider-credential-validation.js";
import { assertNoCredentialFields, ProviderWriteSchema } from "../../agents/providers/schema.js";
import {
  deleteProvider,
  getProvider,
  readProviders,
  setProviderEnabled,
  upsertProvider,
} from "../../agents/providers/store.js";
import { validateTypeSafeProviderCredential } from "../../agents/providers/typesafe-credential-validation.js";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { PLAYER_ONE_VOICE_DISPLAY_NAME, isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import type { ProviderAccount } from "../../catalog/catalogue-format.js";
import {
  curatedProviderAccount,
  curatedProviderPageLinks,
  type ProviderPageLinks,
} from "../../catalog/curated-models.js";
import { curatedProviderOffers, type ProviderOfferKind } from "../../catalog/provider-offers.js";
import { loadConfig } from "../../config/config.js";
import { invalidateProviderUsageSummaryCache } from "../../infra/provider-usage.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isCatalogueHookProviderId } from "../../plugins/catalogue-hook-providers.js";
import { buildApiKeyCredential } from "../../plugins/provider-auth-helpers.js";
import { resolveAvailableProviders } from "../../plugins/providers.runtime.js";
import { VAULT_CUTOVER_MARKER } from "../../vault/migration/auth-profiles.js";
import type { ProviderCredentialDestination } from "../../vault/provider-credential-destination.js";
import {
  deleteProviderVaultCredentials,
  linkProviderVaultCredential,
  parseProviderVaultRef,
  ProviderVaultCredentialInputError,
  validateAndLinkProviderVaultCredential,
  withProviderVaultCredential,
} from "../../vault/provider-credentials.js";
import type { VaultRef } from "../../vault/types.js";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  formatValidationErrors,
  validateProvidersDeleteParams,
  validateProvidersGetParams,
  validateProvidersListParams,
  validateProvidersSetEnabledParams,
  validateProvidersSetAccountOrderParams,
  validateProvidersClearAccountDisabledParams,
  validateProvidersSetAccountPlaceParams,
  validateProvidersRedeemPlaceGrantParams,
  validateProvidersSetAccountDisabledParams,
  validateProvidersSetAccountNameParams,
  validateProvidersSetParams,
  validateProvidersTestParams,
  validateProvidersDiscoverParams,
} from "../protocol/index.js";
import { redeemRoutableGrant } from "../routable-keys-notice.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export function providerConnectErrorShape(error: unknown): ErrorShape {
  // A credential refused (or not verifiable) BEFORE the profile was linked: the
  // captured vault item authenticates nothing, so the browser may discard it.
  const safeToDiscardCredentialRef =
    error instanceof KimiCredentialValidationError ||
    error instanceof KimiCredentialValidationUnavailableError ||
    error instanceof ProviderCredentialValidationError ||
    error instanceof ProviderCredentialValidationUnavailableError;
  return errorShape(
    error instanceof ProviderVaultCredentialInputError ||
      error instanceof KimiCredentialValidationError ||
      error instanceof ProviderCredentialValidationError
      ? ErrorCodes.INVALID_REQUEST
      : ErrorCodes.UNAVAILABLE,
    error instanceof Error ? error.message : String(error),
    safeToDiscardCredentialRef ? { details: { safeToDiscardCredentialRef: true } } : undefined,
  );
}

// Providers store control plane. Provider CONNECTION lives in the runtime-owned
// SQLite store (no config writes, no restarts): the connection overlay merges it
// into `cfg.models.providers` at config resolution, so a store edit is picked up
// within the cache TTL. `providers.set` validates through the strict Zod
// write-boundary and rejects any credential field; `providers.test` is a pure,
// side-effect-free connectivity probe. The Settings -> Providers UI drives these.
//
// SECRET MATERIAL NEVER ENTERS THE PROVIDERS STORE OR THESE RPC PARAMS.
// Validation rejects raw strings and legacy vault tokens. The browser captures
// material directly into the encrypted vault; provider RPCs receive only a
// native ref, and auth-profiles contains only that ref.

/**
 * Validate an inbound provider payload through the credential gate then the
 * strict schema. Returns the parsed record or an error message (never throws).
 */
function parseProviderPayload(raw: unknown):
  | { ok: true; value: import("../../agents/providers/schema.js").ProviderWrite }
  | {
      ok: false;
      message: string;
    } {
  try {
    assertNoCredentialFields(raw);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  const parsed = ProviderWriteSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: `invalid provider: ${parsed.error.message}` };
  }
  // Player One Provider is the platform's, linked at boot from the key it supplies:
  // nobody connects, edits or re-keys it (canon/player-one-voice.ts).
  if (isVoiceOnlyProvider(parsed.data.id)) {
    return {
      ok: false,
      message: `${parsed.data.id} is ${PLAYER_ONE_VOICE_DISPLAY_NAME}, which the platform supplies for voice; it cannot be connected or changed here.`,
    };
  }
  return { ok: true, value: parsed.data };
}

const RAW_PROVIDER_CREDENTIAL_REJECTION =
  "Raw provider credentials and legacy vault tokens are not accepted; use credentialRef from direct browser capture";
const RAW_PROVIDER_CREDENTIAL_FIELDS = new Set([
  "accessToken",
  "apiKey",
  "apiToken",
  "api_key",
  "bearerToken",
  "credential",
  "key",
  "secret",
  "token",
  "value",
]);
const PROVIDER_CONNECT_FIELDS = new Set([
  "accountPlan",
  "credentialRef",
  "profileLabel",
  "projectId",
  "provider",
  "requestedBy",
]);

function hasRawProviderCredentialField(params: Record<string, unknown>): boolean {
  return Object.keys(params).some((key) => RAW_PROVIDER_CREDENTIAL_FIELDS.has(key));
}

function parseProjectId(value: unknown): { ok: true; value?: string } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, message: "projectId must be a non-empty string" };
  }
  return { ok: true, value: value.trim() };
}

function parseDiscoverParams(
  params: Record<string, unknown>,
): { ok: true; credentialRef?: VaultRef; projectId?: string; requestedBy?: string } | { ok: false; message: string } {
  if (hasRawProviderCredentialField(params)) {
    return { ok: false, message: RAW_PROVIDER_CREDENTIAL_REJECTION };
  }
  const { credentialRef, projectId, requestedBy: requestedByRaw, ...base } = params;
  if (!validateProvidersDiscoverParams(base)) {
    return {
      ok: false,
      message: `invalid providers.discover params: ${formatValidationErrors(validateProvidersDiscoverParams.errors)}`,
    };
  }
  const parsedProject = parseProjectId(projectId);
  if (!parsedProject.ok) {
    return parsedProject;
  }
  const requestedBy = parseRequestedBy(requestedByRaw);
  if (!requestedBy.ok) {
    return requestedBy;
  }
  if (credentialRef === undefined) {
    return { ok: true, projectId: parsedProject.value };
  }
  try {
    return {
      ok: true,
      credentialRef: parseProviderVaultRef(credentialRef),
      projectId: parsedProject.value,
      ...(requestedBy.value ? { requestedBy: requestedBy.value } : {}),
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a connectable row adds for the connect card: the generic card's copy
 * (KNOWN_PROVIDERS `card`, only where declared), the account notes and
 * switches the provider's catalogue file declares (`account`), and its page
 * links (`links`: models, pricing, docs, status, keys, terms, data use; never
 * the models endpoint). The card's key link is the catalogue's `links.keys`
 * where the file declares one, so the catalogue is the one source of it; the
 * card's own URL stands only for a provider whose file has none. Each part is
 * left out when absent, so a row without them is unchanged.
 */
export function connectCardFields(providerId: string): {
  card?: KnownProviderCard;
  account?: ProviderAccount;
  links?: ProviderPageLinks;
  kinds?: ProviderOfferKind[];
} {
  const card = getKnownProvider(providerId)?.card;
  const account = curatedProviderAccount(providerId);
  const links = curatedProviderPageLinks(providerId);
  // What the provider offers, from its catalogue file: the card lists it.
  const kinds = curatedProviderOffers(providerId);
  return {
    ...(card
      ? {
          card: {
            ...card,
            keyHelp: { ...card.keyHelp, url: links?.keys ?? card.keyHelp.url },
            ...(card.endpoints ? { endpoints: card.endpoints.map((endpoint) => ({ ...endpoint })) } : {}),
          },
        }
      : {}),
    ...(account ? { account } : {}),
    ...(links ? { links } : {}),
    ...(kinds.length > 0 ? { kinds } : {}),
  };
}

function parseConnectParams(
  params: Record<string, unknown>,
):
  | { ok: true; credentialRef: VaultRef; projectId?: string; accountPlan?: boolean; requestedBy?: string }
  | { ok: false; message: string } {
  if (hasRawProviderCredentialField(params)) {
    return { ok: false, message: RAW_PROVIDER_CREDENTIAL_REJECTION };
  }
  const unexpectedField = Object.keys(params).find((key) => !PROVIDER_CONNECT_FIELDS.has(key));
  if (unexpectedField) {
    return {
      ok: false,
      message: `invalid providers.connect params: unexpected field ${unexpectedField}`,
    };
  }
  const { accountPlan, credentialRef, profileLabel, projectId } = params;
  if (credentialRef === undefined) {
    return { ok: false, message: "credentialRef is required" };
  }
  if (!("provider" in params)) {
    return { ok: false, message: "provider is required" };
  }
  if (profileLabel !== undefined && (typeof profileLabel !== "string" || !profileLabel.trim())) {
    return {
      ok: false,
      message: "profileLabel must be a non-empty string",
    };
  }
  if (accountPlan !== undefined && typeof accountPlan !== "boolean") {
    return { ok: false, message: "accountPlan must be true or false" };
  }
  const parsedProject = parseProjectId(projectId);
  if (!parsedProject.ok) {
    return parsedProject;
  }
  const requestedBy = parseRequestedBy(params.requestedBy);
  if (!requestedBy.ok) {
    return requestedBy;
  }
  try {
    return {
      ok: true,
      credentialRef: parseProviderVaultRef(credentialRef),
      projectId: parsedProject.value,
      ...(accountPlan !== undefined ? { accountPlan } : {}),
      ...(requestedBy.value ? { requestedBy: requestedBy.value } : {}),
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Resolve the connection to probe/discover from an `{ id }` (a stored provider)
 * or an `{ provider }` (an unsaved, credential-gated payload). Shared by
 * `providers.test` and `providers.discover` so the id/inline resolution lives in
 * one place. Returns the provider id too (the discover path needs it to look up
 * the stored credential).
 */
const trimSlash = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();

/**
 * Whether the stored key for a target's provider may be sent to the target's
 * endpoint. A stored connection's own endpoint always may. An unsaved payload's
 * endpoint is the caller's to choose, so the stored key goes there only when it
 * is that provider's stored endpoint or one its known entry offers (its default
 * or a card region); anywhere else discovery runs with no key, so a caller
 * cannot point an existing key at a host of its choosing. A payload that names
 * no endpoint gets no key either: the probe then falls back to a default of its
 * type's (`type: "ollama"` probes 127.0.0.1:11434 over plain http), which is no
 * endpoint of the provider's.
 */
function storedKeyMayGoTo(resolved: { providerId: string; inline: boolean; target: { baseUrl?: string } }): boolean {
  if (!resolved.inline) {
    return true;
  }
  if (!resolved.target.baseUrl?.trim()) {
    return false;
  }
  const allowed = [getProvider(resolved.providerId)?.baseUrl, ...officialProviderEndpoints(resolved.providerId)]
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map(trimSlash);
  return allowed.includes(trimSlash(resolved.target.baseUrl));
}

/** The endpoints a provider's known entry offers: its default, its per-API bases and its card regions. */
function officialProviderEndpoints(providerId: string): string[] {
  const known = getKnownProvider(providerId);
  return [
    known?.baseUrl,
    ...Object.values(known?.baseUrlByApi ?? {}),
    ...(known?.card?.endpoints ?? []).map((endpoint) => endpoint.baseUrl),
  ]
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map(trimSlash);
}

/**
 * Where a connection will send a Vault item linked by reference, for the check
 * that keeps an existing key from going to a host the caller chose
 * (vault/provider-credential-destination.ts).
 */
function providerCredentialDestination(
  providerId: string,
  params: { baseUrl?: string; defaultsToOwnEndpoint: boolean; requestedBy?: string },
): ProviderCredentialDestination {
  const knownProvider = getKnownProvider(providerId) !== undefined;
  const baseUrl = params.baseUrl?.trim() ? params.baseUrl : undefined;
  const storedBaseUrl = getProvider(providerId)?.baseUrl;
  return {
    ...(baseUrl ? { baseUrl } : {}),
    // With no endpoint named, a known provider connects at its own default;
    // anything else falls back to a default of its type or the config's.
    ownEndpoint: !baseUrl && knownProvider && params.defaultsToOwnEndpoint,
    official: officialProviderEndpoints(providerId),
    knownProvider,
    ...(storedBaseUrl ? { storedBaseUrl } : {}),
    ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
  };
}

/** The agent whose `providers` tool sent the request (agents/tools/providers.ts), when one did. */
function parseRequestedBy(value: unknown): { ok: true; value?: string } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    return { ok: false, message: "requestedBy must be a non-empty string" };
  }
  return { ok: true, value: value.trim() };
}

function resolveProviderTarget(p: {
  id?: string;
  provider?: unknown;
}):
  | { ok: true; providerId: string; inline: boolean; target: { type: string; api?: string; baseUrl?: string } }
  | { ok: false; message: string } {
  if (p.provider !== undefined) {
    const parsed = parseProviderPayload(p.provider);
    if (!parsed.ok) {
      return { ok: false, message: parsed.message };
    }
    const connectionProblem = amazonBedrockConnectionProblem(parsed.value);
    if (connectionProblem) {
      return { ok: false, message: connectionProblem };
    }
    return {
      ok: true,
      providerId: parsed.value.id,
      inline: true,
      target: { type: parsed.value.type, api: parsed.value.api, baseUrl: parsed.value.baseUrl },
    };
  }
  if (p.id) {
    const stored = getProvider(p.id);
    if (!stored) {
      return { ok: false, message: `unknown provider: ${p.id}` };
    }
    return {
      ok: true,
      providerId: stored.id,
      inline: false,
      target: { type: stored.type, api: stored.api, baseUrl: stored.baseUrl },
    };
  }
  return { ok: false, message: "needs an id or a provider" };
}

/**
 * What `enabled` does a provider upsert carry? (#488, {e9c}'s writer audit)
 *
 * The operator's switch is INTENT and nothing automatic-ish may overwrite it
 * silently: reconnecting a credential, or editing a base URL, is not "turn
 * the provider back on". So an existing row's bit is PRESERVED unless the
 * caller states `enabled` explicitly; only a NEW row defaults to on. Ruling
 * 21 (a deliberate reconnect lifts a disable) is an ACCOUNT-level rule and
 * deliberately does not reach the provider switch -- mixing the levels is the
 * conflation the three-level family exists to prevent. The operator flips the
 * provider back on deliberately, with the control built for it.
 */
export function resolveUpsertEnabled(params: {
  requested: boolean | undefined;
  existing: boolean | undefined;
}): boolean {
  return params.requested ?? params.existing ?? true;
}

const placeLog = createSubsystemLogger("gateway/providers");

export const providersHandlers: GatewayRequestHandlers = {
  "providers.list": async ({ params, respond }) => {
    if (!validateProvidersListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.list params: ${formatValidationErrors(validateProvidersListParams.errors)}`,
        ),
      );
      return;
    }
    respond(true, { providers: readProviders() }, undefined);
  },

  "providers.get": async ({ params, respond }) => {
    if (!validateProvidersGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.get params: ${formatValidationErrors(validateProvidersGetParams.errors)}`,
        ),
      );
      return;
    }
    const { id } = params as { id: string };
    respond(true, { provider: getProvider(id) ?? null }, undefined);
  },

  "providers.set": async ({ params, respond }) => {
    if (!validateProvidersSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.set params: ${formatValidationErrors(validateProvidersSetParams.errors)}`,
        ),
      );
      return;
    }
    const parsed = parseProviderPayload((params as { provider: unknown }).provider);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    const connectionProblem = amazonBedrockConnectionProblem(parsed.value);
    if (connectionProblem) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, connectionProblem));
      return;
    }
    try {
      const discovery = parsed.value.discovery ?? false;
      upsertProvider(
        {
          id: parsed.value.id,
          type: parsed.value.type,
          baseUrl: parsed.value.baseUrl,
          api: parsed.value.api,
          enabled: resolveUpsertEnabled({
            requested: parsed.value.enabled,
            existing: getProvider(parsed.value.id)?.enabled,
          }),
          discovery,
          meta: parsed.value.meta,
        },
        "operator",
      );
      // A newly enabled discovery provider has no models in the cache yet, and
      // the background refresh is TTL-gated (up to 5 min), so the picker would
      // show it empty until the TTL lapsed. Kick an immediate refresh (bypasses
      // the TTL); discovery-cache then invalidates the model catalogue when it
      // lands, so the new provider's models appear within seconds.
      if (discovery) {
        // An operator save is the manual refresh: drop any discovery back-off
        // this provider is sitting in so the very next attempt asks again,
        // rather than waiting out a window that only time would clear.
        clearProviderDiscoveryBackoff(parsed.value.id);
        void refreshProviderDiscovery().catch(() => {});
      }
      // Tell connected UIs to refetch their model/provider lists (the store is
      // separate from 1p.json, so this write emits no config.changed of its
      // own). For a discovery provider the refresh above lands the live list a
      // beat later and emits again, so the new models appear without a reload.
      emitCatalogChanged("providers.set");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.delete": async ({ params, respond }) => {
    if (!validateProvidersDeleteParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.delete params: ${formatValidationErrors(validateProvidersDeleteParams.errors)}`,
        ),
      );
      return;
    }
    const { id } = params as { id: string };
    try {
      // "Remove a provider" removes every runtime credential binding, not just
      // the store row. Provider-owned vault items are deleted; independently
      // captured source items are retained with this integration grant revoked.
      const authRemoval = await deleteAuthProfilesForProvider({
        provider: id,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (authRemoval.status === "store_unavailable") {
        throw new Error(
          `Cannot remove provider ${id}: auth profile storage is unavailable. Provider configuration was left unchanged.`,
        );
      }
      // Do not hide the provider row until durable credential removal has
      // succeeded. Otherwise the UI reports a disconnect while the credential
      // remains live and can reappear after a restart.
      deleteProvider(id);
      const removedProfiles = authRemoval.removedProfiles;
      const labels = removedProfiles.map((profileId) => {
        const separator = profileId.indexOf(":");
        return separator >= 0 ? profileId.slice(separator + 1) : "default";
      });
      let removedVaultItems: string[] = [];
      let vaultCleanupPending = false;
      try {
        removedVaultItems = await deleteProviderVaultCredentials({
          provider: id,
          labels,
          profileIds: removedProfiles,
        });
      } catch {
        // The provider and its runtime binding are already gone. A locked vault
        // may leave an encrypted item or stale integration grant for later
        // operator cleanup, but the auth-profile binding is already gone.
        vaultCleanupPending = true;
      }
      for (const profileId of removedProfiles) {
        invalidateProviderUsageSummaryCache({ profileId });
      }
      // Auth profiles are also held in the secrets runtime snapshot. Drop that
      // snapshot (and the catalogue derived from it) after the durable deletion,
      // so a direct providers.delete RPC cannot leave models marked connected.
      // Keep the specific event below: the generic flush event refreshes picker
      // data, while providers.delete tells clients credentials were removed.
      flushModelProviderCaches();
      emitCatalogChanged("providers.delete");
      respond(true, { ok: true, removedProfiles, removedVaultItems, vaultCleanupPending }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.setEnabled": async ({ params, respond }) => {
    if (!validateProvidersSetEnabledParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setEnabled params: ${formatValidationErrors(validateProvidersSetEnabledParams.errors)}`,
        ),
      );
      return;
    }
    const { id, enabled } = params as { id: string; enabled: boolean };
    try {
      setProviderEnabled(id, enabled, "operator");
      emitCatalogChanged("providers.setEnabled");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // Per-provider ACCOUNT (auth-profile) failover order. `order` is the ordered
  // list of profile ids for ONE provider (e.g. anthropic:default before
  // anthropic:work). This is what resolveAuthProfileOrder reads, so the
  // model-fallback engine tries the operator's preferred account first, then
  // falls over (cooldown-aware) to the next. An empty `order` clears the explicit
  // order (back to round-robin). The provider-level order is the routing store's `providerOrder`.
  "providers.setAccountOrder": async ({ params, respond }) => {
    if (!validateProvidersSetAccountOrderParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountOrder params: ${formatValidationErrors(
            validateProvidersSetAccountOrderParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { provider, order } = params as { provider: string; order: string[] };
    try {
      await setAuthProfileOrder({ provider, order, agentDir: resolvePlayerOneCodingAgentDir() });
      emitCatalogChanged("providers.setAccountOrder");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // A custom name belongs to the ACCOUNT, not the provider brand: two Claude
  // subscriptions can therefore be named independently. It is non-secret
  // auth-profile metadata, so every account-scoped projection can reuse it.
  "providers.setAccountName": async ({ params, respond }) => {
    if (!validateProvidersSetAccountNameParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountName params: ${formatValidationErrors(
            validateProvidersSetAccountNameParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, name } = params as { profileId: string; name: string | null };
    const displayName = name?.trim() || undefined;
    if (displayName && displayName.length > PROVIDER_ACCOUNT_NAME_MAX_LENGTH) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `provider account name must be ${PROVIDER_ACCOUNT_NAME_MAX_LENGTH} characters or fewer`,
        ),
      );
      return;
    }
    try {
      let found = false;
      const updated = await updateAuthProfileStoreWithLock({
        agentDir: resolvePlayerOneCodingAgentDir(),
        updater: (store) => {
          const credential = store.profiles[profileId]; // secret-scan-ok -- profile lookup, not a literal secret
          if (!credential) {
            return false;
          }
          found = true;
          if (authProfileDisplayName(credential) === displayName) {
            return false;
          }
          const next = withAuthProfileDisplayName(credential, displayName);
          store.profiles[profileId] = next;
          return true;
        },
      });
      if (!updated || !found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      invalidateProviderUsageSummaryCache({ profileId });
      emitCatalogChanged("providers.setAccountName");
      respond(true, { ok: true, profileId, name: displayName ?? null }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The operator disable is durable intent on the ACCOUNT row (canon
  // availability, rulings 19/21): distinct from failure cooldowns, distinct
  // from fault injection, lifted only by clear or a deliberate reconnect.
  "providers.setAccountDisabled": async ({ params, respond }) => {
    if (!validateProvidersSetAccountDisabledParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountDisabled params: ${formatValidationErrors(
            validateProvidersSetAccountDisabledParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, durationMs, note } = params as {
      profileId: string;
      durationMs?: number;
      note?: string;
    };
    try {
      const found = await setOperatorDisable({
        profileId,
        durationMs,
        note,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      invalidateProviderUsageSummaryCache({ profileId });
      emitCatalogChanged("providers.setAccountDisabled");
      respond(
        true,
        { ok: true, profileId, until: durationMs === undefined ? null : Date.now() + durationMs },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.clearAccountDisabled": async ({ params, respond }) => {
    if (!validateProvidersClearAccountDisabledParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.clearAccountDisabled params: ${formatValidationErrors(
            validateProvidersClearAccountDisabledParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId } = params as { profileId: string };
    try {
      const cleared = await clearOperatorDisable({
        profileId,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      invalidateProviderUsageSummaryCache({ profileId });
      emitCatalogChanged("providers.clearAccountDisabled");
      respond(true, { ok: true, profileId, cleared }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // An account's place: whether Player One may pick it by itself (canon
  // account-routability). Its own store key beside the order and the switch.
  //
  // Moving an account DOWN is open to an agent (the `providers` tool's
  // set_place). Moving one UP (a place of "routable", or null, which takes it
  // back to the default, and the default is routable) makes a per-token key a
  // failover whenever a subscription is at its limit: the operator's call, from
  // Settings -> Providers. An agent makes a key routable only through
  // providers.redeemPlaceGrant, with the one-time grant the notice's chat holds.
  "providers.setAccountPlace": async ({ params, respond, client }) => {
    if (!validateProvidersSetAccountPlaceParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountPlace params: ${formatValidationErrors(
            validateProvidersSetAccountPlaceParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, place } = params as { profileId: string; place: "routable" | "not_routable" | null };
    if (place !== "not_routable" && !isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "making an account routable is the operator's: they do it in Settings -> Providers, or hand an agent the notice's grant",
        ),
      );
      return;
    }
    try {
      const agentDir = resolvePlayerOneCodingAgentDir();
      if (place === null) {
        await clearAccountPlace({ profileId, agentDir });
      } else if (!(await setAccountPlace({ profileId, place, agentDir }))) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      emitCatalogChanged("providers.setAccountPlace");
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} place=${place ?? "default"}`,
      );
      respond(true, { ok: true, profileId, place }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // An agent may not move an API key into the routable list on its own: it
  // billed per token whenever a subscription is at its limit. The chat the
  // routable-keys notice's button opens holds a one-time grant for exactly the
  // accounts the notice named; this redeems it and places the account.
  "providers.redeemPlaceGrant": async ({ params, respond }) => {
    if (!validateProvidersRedeemPlaceGrantParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.redeemPlaceGrant params: ${formatValidationErrors(
            validateProvidersRedeemPlaceGrantParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, grant } = params as { profileId: string; grant: string };
    try {
      // Check first, use it up only once the account is placed: an unknown account
      // must not burn the grant.
      if (!(await redeemRoutableGrant({ token: grant, profileId, dryRun: true }))) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "that grant does not cover this account: the operator makes a key routable with the notice's button or on the Providers page",
          ),
        );
        return;
      }
      if (!(await setAccountPlace({ profileId, place: "routable", agentDir: resolvePlayerOneCodingAgentDir() }))) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      await redeemRoutableGrant({ token: grant, profileId });
      emitCatalogChanged("providers.redeemPlaceGrant");
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} place=routable via=grant`,
      );
      respond(true, { ok: true, profileId, place: "routable" }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.test": async ({ params, respond }) => {
    if (!validateProvidersTestParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.test params: ${formatValidationErrors(validateProvidersTestParams.errors)}`,
        ),
      );
      return;
    }
    // Probe an unsaved connection (UI "Test" before save) or a stored one by id.
    const resolved = resolveProviderTarget(params as { id?: string; provider?: unknown });
    if (!resolved.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resolved.message));
      return;
    }
    try {
      respond(true, { result: await probeProviderConnection(resolved.target) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.discover": async ({ params, respond }) => {
    const credentialInput = parseDiscoverParams(params);
    if (!credentialInput.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, credentialInput.message));
      return;
    }
    const p = params as { id?: string; provider?: unknown };
    const resolved = resolveProviderTarget(p);
    if (!resolved.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resolved.message));
      return;
    }
    // A directly captured native ref wins; otherwise resolve the stored native
    // ref from auth-profiles. Material exists only inside this server-owned
    // provider call and is never accepted from, or returned to, the caller.
    try {
      const result = credentialInput.credentialRef
        ? await withProviderVaultCredential(
            {
              provider: resolved.providerId,
              label: "default",
              ref: credentialInput.credentialRef,
              projectId: credentialInput.projectId,
              // A stored connection's own endpoint, or the payload's: an inline
              // payload naming none is probed at its type's default.
              destination: providerCredentialDestination(resolved.providerId, {
                baseUrl: resolved.target.baseUrl,
                defaultsToOwnEndpoint: false,
                requestedBy: credentialInput.requestedBy,
              }),
            },
            async (apiKey) => await discoverProviderModels(resolved.target, { apiKey }),
          )
        : await discoverProviderModels(resolved.target, {
            apiKey: storedKeyMayGoTo(resolved) // secret-scan-ok: resolved credential, not a literal
              ? await resolveProviderApiKeyFromAuthStore(resolved.providerId)
              : undefined,
          });
      respond(true, { result }, undefined);
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(
          err instanceof ProviderVaultCredentialInputError ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  },

  // Connect a provider in ONE admin-gated step: adopt an existing browser-
  // captured vault item, write only its native reference to auth-profiles (via
  // the fail-safe locked writer -- never inline, never in the connection), and
  // save the connection. The `provider` payload is still credential-gated; no
  // secret material or legacy temporary token crosses this RPC.
  //
  // Connection facts + discovery mode come from the KNOWN_PROVIDERS registry
  // when the caller omits them: a known CURATED built-in (zai, anthropic, ...)
  // connects discovery:FALSE so the curated catalogue drives its model list (a
  // /models scan would override the curated set); an aggregator / unknown
  // provider defaults discovery:TRUE so its live /models populate the picker. An
  // explicit caller value always wins.
  "providers.connect": async ({ params, respond }) => {
    const credentialInput = parseConnectParams(params);
    if (!credentialInput.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, credentialInput.message));
      return;
    }
    const p = params as { provider: unknown };
    const parsed = parseProviderPayload(p.provider);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    // Whether the account is on a plan is asked only where the provider's
    // catalogue file offers the question (`account.accountPlan`, or
    // `planUnlessDeclined`, where the answer starts on), and is checked before
    // anything is linked, so a refused answer leaves nothing half-connected.
    const planQuestion = curatedProviderAccount(parsed.value.id);
    if (
      credentialInput.accountPlan !== undefined &&
      planQuestion?.accountPlan !== true &&
      planQuestion?.planUnlessDeclined !== true
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `accountPlan is not offered for provider ${parsed.value.id}: its catalogue file does not declare it`,
        ),
      );
      return;
    }
    const connectionProblem = amazonBedrockConnectionProblem(parsed.value);
    if (connectionProblem) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, connectionProblem));
      return;
    }
    try {
      const providerId = normalizeProviderId(parsed.value.id);
      const known = getKnownProvider(providerId);
      // Multi-account: the credential is stored under `<provider>:<label>`
      // (default "default"). A DISTINCT label adds a SECOND account for the same
      // provider instead of overwriting the first -- and resolveAuthProfileOrder
      // scans every `<provider>:*` store profile into the failover chain, so the
      // new account is picked up automatically with no auth.order config wiring.
      // The provider id stays CANONICAL, so the real provider extension's hooks
      // (tool-stream, thinking policy, usage) apply to every account.
      const labelRaw = (params as { profileLabel?: unknown }).profileLabel;
      const label =
        (typeof labelRaw === "string"
          ? labelRaw
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9._-]+/g, "-")
          : "") || "default";
      // 1) Existing encrypted item -> provider binding. The captured item keeps
      //    its owning project and source provenance. No plaintext is received or
      //    copied; the provider integration receives use-only access.
      const vaultInput = {
        provider: providerId,
        label,
        ref: credentialInput.credentialRef,
        projectId: credentialInput.projectId,
        destination: providerCredentialDestination(providerId, {
          baseUrl: parsed.value.baseUrl,
          defaultsToOwnEndpoint: true,
          requestedBy: credentialInput.requestedBy,
        }),
      };
      const storedCredential =
        providerId === "kimi" || providerId === "moonshot"
          ? await validateAndLinkProviderVaultCredential(vaultInput, async (apiKey) => {
              await validateKimiProviderCredential({
                provider: providerId,
                apiKey,
                baseUrl: parsed.value.baseUrl ?? known?.baseUrl,
              });
            })
          : providerId === "typesafe"
            ? // Judgment-only: no chat model exists for the Test button to
              // probe, so the key is proven here or not linked at all.
              await validateAndLinkProviderVaultCredential(vaultInput, async (apiKey) => {
                await validateTypeSafeProviderCredential({
                  apiKey,
                  baseUrl: parsed.value.baseUrl ?? known?.baseUrl,
                });
              })
            : await linkProviderVaultCredential(vaultInput);
      // 2) Native vault ref -> auth-profiles (the fail-safe locked writer).
      //    The cutover marker deliberately suppresses ENV/config fallback for
      //    this account after a successful connect.
      const authStore = await upsertAuthProfileWithLock({
        profileId: `${providerId}:${label}`,
        credential: /* secret-scan-ok */ buildApiKeyCredential(providerId, storedCredential.ref, {
          vaultCutover: VAULT_CUTOVER_MARKER,
          vaultCutoverMode: "secure",
          vaultMigrationSource: storedCredential.sourceId,
          vaultManaged: "provider-link-v2",
          // Stated only when the operator answered; unstated, a reconnect
          // keeps the earlier answer (canon/account-plan.ts).
          ...(credentialInput.accountPlan !== undefined ? accountPlanMetadata(credentialInput.accountPlan) : {}),
        }),
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!authStore) {
        throw new Error(`Unable to update auth profile ${providerId}:${label}`);
      }
      // 3) Connection -> providers store. EVERY connected provider gets a store
      //    entry so it appears in the Settings -> Providers list (the overlay
      //    surfaces it as a config models.providers entry the UI lists). A KNOWN
      //    curated built-in connects discovery:FALSE -- its models come from the
      //    curated catalogue, not a live /models scan -- while still showing in
      //    the list; a custom endpoint connects discovery:TRUE so its live
      //    /models populate. Base URL / api fall back to KNOWN_PROVIDERS so a
      //    built-in connects from a captured ref alone. Explicit caller value wins.
      //    An entry with no api (xAI) stores none: the catalogue decides it at
      //    dispatch, so a later change of default needs no migration (#867).
      const discovery = parsed.value.discovery ?? (known ? !known.curated : true);
      upsertProvider(
        {
          id: parsed.value.id,
          type: parsed.value.type,
          baseUrl: parsed.value.baseUrl ?? known?.baseUrl,
          api: parsed.value.api ?? known?.api,
          // Reconnecting never silently re-enables a switched-off provider.
          enabled: resolveUpsertEnabled({
            requested: parsed.value.enabled,
            existing: getProvider(parsed.value.id)?.enabled,
          }),
          discovery,
          meta: parsed.value.meta,
        },
        "connect",
      );
      if (discovery) {
        // A connect writes the credential, which is exactly the event a refused
        // key was backed off waiting for. Clear the back-off so the new key is
        // tried at once instead of on the old ladder.
        clearProviderDiscoveryBackoff(parsed.value.id);
        void refreshProviderDiscovery().catch(() => {});
      }
      invalidateProviderUsageSummaryCache({ profileId: `${providerId}:${label}` });
      // Refetch model/provider lists on every connected UI (this modal, the agent
      // `providers` tool, a second tab). Curated built-ins show immediately;
      // discovery providers reappear when the refresh above lands their live list.
      emitCatalogChanged("providers.connect");
      respond(true, { ok: true, profileId: `${providerId}:${label}`, provider: providerId }, undefined);
    } catch (err) {
      respond(false, undefined, providerConnectErrorShape(err));
    }
  },

  // The connectable CATALOGUE: every loaded provider plugin (incl. not-yet-
  // connected ones) + its auth kinds, plus a synthetic "custom" entry for an
  // arbitrary OpenAI-compatible / Ollama endpoint. This is the REAL list (read
  // from the loaded plugin registry, never a hardcoded skill list) so an agent
  // can see what it can connect and pick intelligently. READ-scoped, no side
  // effects. `connectableByAgent` is true when the agent can link a captured
  // API-key/token ref; oauth / device_code need browser sign-in (UI only).
  "providers.available": async ({ params, respond }) => {
    if (!validateProvidersListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.available params: ${formatValidationErrors(validateProvidersListParams.errors)}`,
        ),
      );
      return;
    }
    try {
      // From the manifests, not a load of every provider plugin: the first
      // Providers page open used to pay for that (#824).
      const plugins = resolveAvailableProviders({ config: loadConfig() });
      const seen = new Set<string>();
      const available: Array<Record<string, unknown>> = [];
      for (const plugin of plugins) {
        const id = normalizeProviderId(plugin.id);
        if (!id || seen.has(id)) {
          continue;
        }
        // Skip the player-one-models curation hooks (player-one-curated-*): they register a
        // suppressBuiltInModel hook for an EXISTING provider, they are not
        // connectable provider types, so they don't belong in this catalogue.
        if (isCatalogueHookProviderId(id)) {
          continue;
        }
        seen.add(id);
        const authKinds = plugin.authKinds;
        const known = getKnownProvider(id);
        available.push({
          id,
          label: plugin.label || id,
          authKinds,
          // The agent can link a captured ref; oauth + device_code need the browser.
          connectableByAgent: authKinds.some((kind) => kind === "api_key" || kind === "token"),
          ...(known?.baseUrl ? { baseUrl: known.baseUrl } : {}),
        });
      }
      // Runtime-native providers have no plugin to register them (TypeSafe: a
      // judgment provider with no chat models). Without this the agent
      // `providers` tool answers "unknown_provider" for a brand the Providers
      // page connects happily.
      available.push(...knownProvidersWithoutPlugin(seen));
      // Player One Provider is never an operator's to connect (canon/player-one-voice.ts).
      for (let index = available.length - 1; index >= 0; index -= 1) {
        if (isVoiceOnlyProvider(String(available[index]?.id))) {
          available.splice(index, 1);
        }
      }
      for (const row of available) {
        Object.assign(row, connectCardFields(String(row.id)));
      }
      available.sort((a, b) => String(a.label).localeCompare(String(b.label)));
      // The catch-all: any OpenAI-compatible or Ollama endpoint by URL + captured ref.
      available.push({
        id: "custom",
        label: "Custom (OpenAI-compatible or Ollama endpoint)",
        authKinds: ["api_key"],
        connectableByAgent: true,
        custom: true,
      });
      respond(true, { providers: available }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  /**
   * Move a provider's legacy env-var credential onto the modern store.
   *
   * Plugin-registered until chunk 11 unit 2. The handler shape is the
   * plugin's: `ok:false` becomes a `providers_migrate_failed` error rather
   * than a rejected promise, and a thrown error becomes
   * `providers_migrate_error`, because the Settings MIGRATE button
   * distinguishes them.
   */
  "providers.migrateFromEnv": async ({ params, respond, context }) => {
    try {
      const result = await handleMigrateProviderFromEnv({
        provider: (params as { provider?: string } | undefined)?.provider ?? "",
        stateDir: resolvePlayerOneStateDir(),
        log: context.logGateway,
      });
      if (result.ok) {
        respond(true, result);
      } else {
        respond(false, undefined, {
          code: "providers_migrate_failed",
          message: result.error,
        });
      }
    } catch (error) {
      respond(false, undefined, {
        code: "providers_migrate_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
