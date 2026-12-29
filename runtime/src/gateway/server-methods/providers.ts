import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  deleteAuthProfilesForProvider,
  ensureAuthProfileStore,
  listProfilesForProvider,
  resolveApiKeyForProfile,
  setAuthProfileOrder,
  upsertAuthProfileWithLock,
} from "../../agents/auth-profiles.js";
import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import {
  authProfileDisplayName,
  PROVIDER_ACCOUNT_NAME_MAX_LENGTH,
  withAuthProfileDisplayName,
} from "../../agents/auth-profiles/accounts.js";
import { notifyAdapterOnDisconnect, virtualAccountProfilesOf } from "../../agents/auth-profiles/adapter-sync.js";
import { readProviderConfigEntries, removeProviderConfigEntries } from "../../agents/auth-profiles/auth-remove.js";
import {
  configEntriesRemoveConfirmError,
  matchesConfirmedConfigEntries,
} from "../../agents/auth-profiles/config-profile-references.js";
import { handleMigrateProviderFromEnv } from "../../agents/auth-profiles/migrate-from-env.js";
import { clearOperatorDisable, setOperatorDisable } from "../../agents/auth-profiles/operator-disable.js";
import { clearProviderOwnerBilling } from "../../agents/auth-profiles/owner-billing.js";
import { beginProviderPoolRemoval, reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import {
  ROUTER_MOVE_NEEDS_OPERATOR,
  routerMoveNeedsOperator,
} from "../../agents/auth-profiles/router-address-guard.js";
import { holdMovedRouter, routerConnectionMoves } from "../../agents/auth-profiles/router-moved.js";
import { notSavedOr } from "../../agents/auth-profiles/save-accounts.js";
import {
  getAuthStoreLoadError,
  loadAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import { providersInStore } from "../../agents/auth-profiles/stored-providers.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { clearModelPicksPlanCache } from "../../agents/model-picks.js";
import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { removeProviderFromModelsJson } from "../../agents/models-config.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { normalizeCliProxyBaseUrl } from "../../agents/providers/cliproxy-wire.js";
import {
  credentialCheckFailure,
  managedAccountsConnectionProblem,
  managedRowEditProblem,
  providerConnectionProblem,
  providerCredentialCheck,
} from "../../agents/providers/connect-checks.js";
import { discoverProviderModels } from "../../agents/providers/discover.js";
import {
  clearProviderDiscoveryBackoff,
  forgetProviderDiscovery,
  pruneDiscoveredRowsToLiveRouters,
  refreshProviderDiscovery,
  resolveProviderApiKeyFromAuthStore,
} from "../../agents/providers/discovery-cache.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  getKnownProvider,
  getUserAddressProviderCard,
  isUserAddressProvider,
  type KnownProviderCard,
  knownProvidersWithoutPlugin,
  officialProviderEndpoints as knownOfficialProviderEndpoints,
} from "../../agents/providers/known-providers.js";
import {
  hasStoredPlayerOneTrial,
  newAccountEndsTrialOnConnect,
  type OwnChatContext,
  readSwitchedOffProviderIds,
} from "../../agents/providers/player-one-plans-own-chat.js";
import {
  heldPlayerOnePlanProfileIds,
  keepPlayerOnePlanMarker,
  readPlayerOnePlanMarker,
  runPlayerOnePlanCheck,
  usePlayerOnePlan,
} from "../../agents/providers/player-one-plans.js";
import { probeProviderConnection } from "../../agents/providers/probe.js";
import { providerRowsOf, switchProvider } from "../../agents/providers/provider-switch.js";
import { providerListsModelsPerKey } from "../../agents/providers/router-discovery.js";
import {
  beginRouterKeyRotation,
  forgetRouterKeyRotation,
  recordRouterKeyRetired,
  recordRouterKeyRotation,
  unretireRouterKey,
} from "../../agents/providers/router-key-rotation.js";
import { isRouterParentProvider } from "../../agents/providers/router-parent.js";
import { assertNoCredentialFields, ProviderWriteSchema } from "../../agents/providers/schema.js";
import { fixedOriginUrlKey } from "../../agents/providers/sign-in-destination.js";
import {
  deleteProvider,
  getProvider,
  readProviders,
  upsertProvider,
  type ProviderRecord,
} from "../../agents/providers/store.js";
import { resetKeptOutProviderCache } from "../../agents/routing/kept-out-providers.js";
import {
  clearVanishedRouterCopyPoolsForConnection,
  matchesConfirmedPools,
  poolDisconnectConfirmError,
  poolsContainingProfiles,
} from "../../agents/routing/pool-membership.js";
import { removeProfilesFromAccountPools } from "../../agents/routing/pools-store.js";
import {
  cleanRoutingAfterProviderRemoved,
  upstreamProvidersOfVirtualProfiles,
} from "../../agents/routing/removed-account-entries.js";
import { isHeldRunOwnerTurn } from "../../agents/turn-origin.js";
import { uncheckedKeyMetadata } from "../../canon/account-key-check.js";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { isMachineSignInProvider } from "../../canon/machine-sign-in.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import {
  hasProtectedPlanCheckMetaKey,
  isReservedPlayerOnePlanProfileId,
  isValidPlayerOnePlanId,
  mergePreservingPlanCheckMeta,
  PLAYER_ONE_PLAN_LABEL_RESERVED_MESSAGE,
  isPlayerOnePlanProvider,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  playerOnePlanProviderOfProfile,
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE,
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT,
  withoutPlanModelsMeta,
} from "../../canon/player-one-plans.js";
import { PLAYER_ONE_VOICE_DISPLAY_NAME, isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { profileLabelSlug } from "../../canon/profile-label.js";
import type { ProviderAccount } from "../../catalog/catalogue-format.js";
import {
  curatedProviderAccount,
  curatedProviderPageLinks,
  isCuratedProvider,
  type ProviderPageLinks,
} from "../../catalog/curated-models.js";
import { newAccountPreview, type NewAccountPreview } from "../../catalog/new-account-preview.js";
import { curatedProviderOffers, type ProviderOfferKind } from "../../catalog/provider-offers.js";
import { loadConfig } from "../../config/config.js";
import { invalidateProviderUsageSummaryCache } from "../../infra/provider-usage.js";
import { isCatalogueHookProviderId } from "../../plugins/catalogue-hook-providers.js";
import { buildApiKeyCredential } from "../../plugins/provider-auth-helpers.js";
import { resolveAvailableProviders } from "../../plugins/providers.runtime.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { VAULT_CUTOVER_MARKER } from "../../vault/migration/auth-profiles.js";
import type { ConfirmedKeyLink, ProviderCredentialDestination } from "../../vault/provider-credential-destination.js";
import {
  deleteProviderVaultCredentials,
  linkProviderVaultCredential,
  ProviderKeyLinkConfirmNeededError,
  parseProviderVaultRef,
  ProviderVaultCredentialInputError,
  validateAndLinkProviderVaultCredential,
  withValidatedProviderVaultCredential,
} from "../../vault/provider-credentials.js";
import type { VaultRef } from "../../vault/types.js";
import {
  afterChatUseMayHaveStarted,
  isRoutableOwnChatAccountNow,
  ownChatAccountsOfProvider,
} from "../player-one-plans-own-account.js";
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
  validateProvidersSetAccountDisabledParams,
  validateProvidersSetAccountNameParams,
  validateProvidersSetParams,
  validateProvidersTestParams,
  validateProvidersDiscoverParams,
} from "../protocol/index.js";
import { removeRouterMintedClientKeysOnDisconnect, type RouterClientKeyLeftover } from "../router-panel/client-key.js";
import {
  hasProtectedRouterPanelMetaKey,
  isCliProxyProviderRecord,
  isLinkedRouterProvider,
  isSameCliProxyRouterAddress,
  mergePreservingRouterPanelMeta,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
  routerManagementLinks,
  type RouterManagementLinks,
} from "../router-panel/config.js";
import { isAuthoritativeRouterOperator } from "../router-panel/rpc.js";
import { forgetRouterPanelSessions } from "../router-panel/signin.js";
import { trialChatHold } from "../trial-chat-hold.js";
import { isInternalLoopbackToolCaller, isOperatorCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import {
  disconnectGate,
  leavesNoAccount,
  removalLeavesEmpty,
  removalLeavesEmptyRefusal,
} from "./disconnect-references.js";
import { forgetProviderOrders } from "./kind-positions.js";
import { consumeOperatorRouterConnectToken } from "./operator-router-connect-approval.js";
import { confirmedLinkCallerProblem } from "./providers-confirmed-link.js";
import { mintedKeyMoveProblem } from "./providers-minted-binding.js";
import { planCorrectionOnConnect } from "./providers-plan-reconnect.js";
import {
  buildCliProxyReplaceConfirmFacts,
  checkCliProxyReplace,
  withChatsOnRouter,
} from "./providers-router-replace.js";
import type { GatewayRequestHandlers } from "./types.js";

const PLAN_CHECK_META_PROTECTED_MESSAGE =
  "meta.planCheck is server-owned: only the Player One plan check writes it (providers.plans.check).";
const ROUTER_PANEL_META_PROTECTED_MESSAGE =
  "meta.routerPanel is server-owned and can only be managed via operator router panel RPCs.";
const LINKED_ROUTER_OPERATOR_ONLY_MESSAGE =
  "Only the operator may change the endpoint, type, enabled state, or registration of a router provider with a linked management key: they do it in Admin → Accounts & Pools, where the router's address is in its Settings.";

function routerProviderSecurityChange(
  existing: ReturnType<typeof getProvider>,
  next: { baseUrl?: string; type: string; enabled: boolean },
): {
  endpointOrTypeChanged: boolean;
  rootOrTypeChanged: boolean;
  enabledChanged: boolean;
  disabled: boolean;
} {
  if (!existing) {
    return {
      endpointOrTypeChanged: false,
      rootOrTypeChanged: false,
      enabledChanged: false,
      disabled: !next.enabled,
    };
  }
  const existingRoot = normalizeRouterUpstreamRootUrl(existing.baseUrl);
  const nextRoot = normalizeRouterUpstreamRootUrl(next.baseUrl);
  const rawBaseChanged = (existing.baseUrl?.trim() || undefined) !== (next.baseUrl?.trim() || undefined);
  const rootOrTypeChanged = nextRoot !== existingRoot || next.type !== existing.type;
  const sameCliProxyRoot =
    isCliProxyProviderRecord(existing) &&
    next.type.trim().toLowerCase() === "cliproxy" &&
    existingRoot !== undefined &&
    existingRoot === nextRoot;
  return {
    endpointOrTypeChanged: rootOrTypeChanged || (!sameCliProxyRoot && rawBaseChanged),
    rootOrTypeChanged,
    enabledChanged: next.enabled !== existing.enabled,
    disabled: !next.enabled,
  };
}

/**
 * Whether the caller of a same-address CLIProxyAPI rotation carries owner authority (T-1212):
 * - the operator's own connection (`isOperatorCaller`), OR
 * - an in-process agent tool call over the loopback gateway whose live run (`requestedRunId`,
 *   `requestedFrom`) is held in this process with `senderIsOwner: true` (`isHeldRunOwnerTurn`).
 * Any caller without owner authority fails closed so P2-3 clears `ownerBilling` and `order`.
 */
function callerHasOwnerAuthorityForSameRouterRotation(
  client: Parameters<typeof isOperatorCaller>[0],
  params: { requestedBy?: string; requestedFrom?: string; requestedRunId?: string },
): boolean {
  if (isOperatorCaller(client)) {
    return true;
  }
  if (!isInternalLoopbackToolCaller(client)) {
    return false;
  }
  const sessionKey = params.requestedFrom?.trim();
  const runId = params.requestedRunId?.trim();
  if (!sessionKey || !runId) {
    return false;
  }
  if (params.requestedBy?.trim()) {
    const parsedAgent = parseAgentSessionKey(sessionKey)?.agentId;
    if (parsedAgent !== params.requestedBy.trim().toLowerCase()) {
      return false;
    }
  }
  return isHeldRunOwnerTurn(runId, sessionKey);
}

export function providerConnectErrorShape(error: unknown): ErrorShape {
  // A credential refused (or not verifiable) BEFORE the profile was linked: the
  // captured vault item authenticates nothing, so the browser may discard it.
  const failure = credentialCheckFailure(error);
  const safeToDiscardCredentialRef = failure !== undefined;
  if (error instanceof ProviderKeyLinkConfirmNeededError) {
    // The item is kept (it is someone's key already); the facts are what an agent's confirm step names.
    return errorShape(ErrorCodes.INVALID_REQUEST, error.message, {
      details: { keyLinkConfirm: error.facts },
    });
  }
  return errorShape(
    error instanceof ProviderVaultCredentialInputError || failure === "refused"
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
// side-effect-free connectivity probe. The Admin → Accounts UI drives these.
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
  // Player One Voice is the platform's, linked at boot from the key it supplies:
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
  "acknowledgeReplace",
  "credentialRef",
  "holdBillingUses",
  "operatorConnectToken",
  "profileLabel",
  "projectId",
  "provider",
  "requestedBy",
  "confirmedLink",
  "requestedFrom",
  "requestedRunId",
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
  const card = getKnownProvider(providerId)?.card ?? getUserAddressProviderCard(providerId);
  const account = curatedProviderAccount(providerId);
  const links = curatedProviderPageLinks(providerId);
  // What the provider offers, from its catalogue file: the card lists it.
  const kinds = curatedProviderOffers(providerId);
  return {
    ...(card
      ? {
          card: {
            ...card,
            ...(card.keyHelp ? { keyHelp: { ...card.keyHelp, url: links?.keys ?? card.keyHelp.url } } : {}),
            ...(card.endpoints ? { endpoints: card.endpoints.map((endpoint) => ({ ...endpoint })) } : {}),
            ...(card.baseUrlField ? { baseUrlField: { ...card.baseUrlField } } : {}),
          },
        }
      : {}),
    ...(account ? { account } : {}),
    ...(links ? { links } : {}),
    ...(kinds.length > 0 ? { kinds } : {}),
  };
}

function parseConnectParams(params: Record<string, unknown>):
  | {
      ok: true;
      credentialRef: VaultRef;
      projectId?: string;
      accountPlan?: boolean;
      holdBillingUses?: boolean;
      requestedBy?: string;
      confirmedLink?: ConfirmedKeyLink;
      requestedFrom?: string;
      requestedRunId?: string;
      acknowledgeReplace?: string;
      operatorConnectToken?: string;
    }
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
  const holdBillingUses = params.holdBillingUses;
  if (holdBillingUses !== undefined && typeof holdBillingUses !== "boolean") {
    return { ok: false, message: "holdBillingUses must be true or false" };
  }
  const parsedProject = parseProjectId(projectId);
  if (!parsedProject.ok) {
    return parsedProject;
  }
  const requestedBy = parseRequestedBy(params.requestedBy);
  if (!requestedBy.ok) {
    return requestedBy;
  }
  const confirmedLink = parseConfirmedLink(params.confirmedLink);
  if (!confirmedLink.ok) {
    return confirmedLink;
  }
  const requestedFrom = params.requestedFrom;
  if (
    requestedFrom !== undefined &&
    (typeof requestedFrom !== "string" || !requestedFrom.trim() || requestedFrom.length > 300)
  ) {
    return { ok: false, message: "requestedFrom must be the session key the confirm was given in" };
  }
  const requestedRunId = params.requestedRunId;
  if (
    requestedRunId !== undefined &&
    (typeof requestedRunId !== "string" || !requestedRunId.trim() || requestedRunId.length > 200)
  ) {
    return { ok: false, message: "requestedRunId must be a non-empty string" };
  }
  const acknowledgeReplace = params.acknowledgeReplace;
  if (
    acknowledgeReplace !== undefined &&
    (typeof acknowledgeReplace !== "string" || !acknowledgeReplace.trim() || acknowledgeReplace.length > 200)
  ) {
    return { ok: false, message: "acknowledgeReplace must be a non-empty string" };
  }
  const operatorConnectToken = params.operatorConnectToken;
  if (
    operatorConnectToken !== undefined &&
    (typeof operatorConnectToken !== "string" || !operatorConnectToken.trim() || operatorConnectToken.length > 200)
  ) {
    return { ok: false, message: "operatorConnectToken must be a non-empty string" };
  }
  try {
    return {
      ok: true,
      credentialRef: parseProviderVaultRef(credentialRef),
      projectId: parsedProject.value,
      ...(accountPlan !== undefined ? { accountPlan } : {}),
      ...(holdBillingUses === true ? { holdBillingUses } : {}),
      ...(requestedBy.value ? { requestedBy: requestedBy.value } : {}),
      ...(confirmedLink.value ? { confirmedLink: confirmedLink.value } : {}),
      ...(typeof requestedFrom === "string" ? { requestedFrom: requestedFrom.trim() } : {}),
      ...(typeof requestedRunId === "string" ? { requestedRunId: requestedRunId.trim() } : {}),
      ...(typeof acknowledgeReplace === "string" ? { acknowledgeReplace: acknowledgeReplace.trim() } : {}),
      ...(typeof operatorConnectToken === "string" ? { operatorConnectToken: operatorConnectToken.trim() } : {}),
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
/**
 * A new account's preview for the Add an account dialog: a router connection never makes images itself (its copies
 * do, each with its own served kinds), so its card leaves image generation out, as `servedKindsOfStoredProfile` does
 * once it is stored.
 */
type TrialPreviewState =
  | { kind: "known"; store: AuthProfileStore; context: OwnChatContext }
  | { kind: "unknown"; context: OwnChatContext };

const EMPTY_PREVIEW_STORE: AuthProfileStore = { version: 1, profiles: {} };

/**
 * Attaches `endsTrialOnConnect` / `endsTrialIfOnPlan` (or `endsTrialUnknown` / `endsTrialUnknownIfOnPlan` when the
 * auth store could not be read) to a `newAccount` preview using `newAccountEndsTrialOnConnect` — the exact same
 * `writeNewAccountPlacements` + `isRoutableOwnChatAccount` predicate that removes the trial on connect. Leaves all
 * four fields absent when the store is readable and holds no free trial.
 */
function withTrialConnectFlags(
  providerId: string,
  preview: { key: NewAccountPreview; signIn: NewAccountPreview },
  trial: TrialPreviewState | undefined,
): { key: NewAccountPreview; signIn: NewAccountPreview } {
  if (!trial) {
    return preview;
  }
  const store = trial.kind === "known" ? trial.store : EMPTY_PREVIEW_STORE;
  const assume = trial.kind === "unknown" ? { assumeTrialStored: true as const } : {};
  const account = curatedProviderAccount(providerId);
  const asksPlan = Boolean(account?.accountPlan || (account?.plan === "always" && account?.planUnlessDeclined));
  let key: NewAccountPreview = preview.key;
  if (asksPlan) {
    const endsWhenOff = newAccountEndsTrialOnConnect(
      store,
      { provider: providerId, signIn: false, onPlan: false, ...assume },
      trial.context,
    );
    const endsWhenOn = newAccountEndsTrialOnConnect(
      store,
      { provider: providerId, signIn: false, onPlan: true, ...assume },
      trial.context,
    );
    if (endsWhenOff) {
      key = trial.kind === "known" ? { ...key, endsTrialOnConnect: true } : { ...key, endsTrialUnknown: true };
    } else if (endsWhenOn) {
      key = trial.kind === "known" ? { ...key, endsTrialIfOnPlan: true } : { ...key, endsTrialUnknownIfOnPlan: true };
    }
  } else if (newAccountEndsTrialOnConnect(store, { provider: providerId, signIn: false, ...assume }, trial.context)) {
    key = trial.kind === "known" ? { ...key, endsTrialOnConnect: true } : { ...key, endsTrialUnknown: true };
  }
  const signInEnds = newAccountEndsTrialOnConnect(
    store,
    { provider: providerId, signIn: true, ...assume },
    trial.context,
  );
  const signIn: NewAccountPreview = signInEnds
    ? trial.kind === "known"
      ? { ...preview.signIn, endsTrialOnConnect: true }
      : { ...preview.signIn, endsTrialUnknown: true }
    : preview.signIn;
  return { key, signIn };
}

function newAccountPreviewOfRow(
  providerId: string,
  trial?: TrialPreviewState,
): {
  key: NewAccountPreview;
  signIn: NewAccountPreview;
} {
  const preview = newAccountPreview(providerId);
  const shaped = isRouterParentProvider(providerId)
    ? {
        key: { ...preview.key, serves: preview.key.serves.filter((kind) => kind !== "image-generation") },
        signIn: { ...preview.signIn, serves: preview.signIn.serves.filter((kind) => kind !== "image-generation") },
      }
    : preview;
  return withTrialConnectFlags(providerId, shaped, trial);
}

const trimSlash = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();

function isCliProxyTarget(providerId: string, type?: string): boolean {
  return normalizeProviderId(providerId) === "cliproxy" || type?.trim().toLowerCase() === "cliproxy";
}

/**
 * Normalizes a connection's base URL when its provider uses a canonical base
 * form (for CLIProxyAPI, `<root>/v1` so `/models` discovery, probes, and
 * stored-endpoint comparisons treat bare root and `/v1` identically).
 */
function normalizeConnectionBaseUrl(
  providerId: string,
  type: string | undefined,
  baseUrl: string | undefined,
): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isCliProxyTarget(providerId, type)) {
    return normalizeCliProxyBaseUrl(trimmed);
  }
  return trimmed;
}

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
function storedKeyMayGoTo(resolved: {
  providerId: string;
  inline: boolean;
  target: { type?: string; baseUrl?: string };
}): boolean {
  const known = getKnownProvider(resolved.providerId);
  if (known?.fixedOrigin) {
    const candidate = fixedOriginUrlKey(resolved.target.baseUrl?.trim());
    if (!candidate) {
      return false;
    }
    const allowed = new Set(
      officialProviderEndpoints(resolved.providerId)
        .map((url) => fixedOriginUrlKey(url))
        .filter((entry): entry is string => entry !== undefined),
    );
    return allowed.has(candidate);
  }
  if (!resolved.inline) {
    return true;
  }
  if (!resolved.target.baseUrl?.trim()) {
    return false;
  }
  const stored = getProvider(resolved.providerId);
  const storedBaseUrl = stored?.baseUrl
    ? (normalizeConnectionBaseUrl(resolved.providerId, stored.type, stored.baseUrl) ?? stored.baseUrl)
    : undefined;
  const targetBaseUrl =
    normalizeConnectionBaseUrl(resolved.providerId, resolved.target.type, resolved.target.baseUrl) ??
    resolved.target.baseUrl;
  const allowed = [storedBaseUrl, ...officialProviderEndpoints(resolved.providerId)]
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map(trimSlash);
  return allowed.includes(trimSlash(targetBaseUrl));
}

/** The endpoints a provider's known entry offers: its default, its per-API bases, approved origins and card regions. */
function officialProviderEndpoints(providerId: string): string[] {
  return knownOfficialProviderEndpoints(providerId)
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
  params: {
    baseUrl?: string;
    type?: string;
    defaultsToOwnEndpoint: boolean;
    requestedBy?: string;
    confirmedLink?: ConfirmedKeyLink;
  },
): ProviderCredentialDestination {
  const known = getKnownProvider(providerId);
  const knownProvider = known !== undefined;
  const baseUrl =
    normalizeConnectionBaseUrl(providerId, params.type, params.baseUrl) ??
    (params.baseUrl?.trim() ? params.baseUrl : undefined);
  const stored = getProvider(providerId);
  const storedBaseUrl = stored?.baseUrl
    ? (normalizeConnectionBaseUrl(providerId, stored.type, stored.baseUrl) ?? stored.baseUrl)
    : undefined;
  return {
    ...(known?.attributedKeysOnly ? { attributedOnly: true } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    // With no endpoint named, a known provider connects at its own default;
    // anything else falls back to a default of its type or the config's.
    ownEndpoint: !baseUrl && knownProvider && params.defaultsToOwnEndpoint,
    official: officialProviderEndpoints(providerId),
    knownProvider,
    ...(storedBaseUrl ? { storedBaseUrl } : {}),
    ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
    ...(known?.baseUrl ? { ownBaseUrl: known.baseUrl } : {}),
    itemEndpointsVia,
    ...(params.confirmedLink ? { confirmedLink: params.confirmedLink } : {}),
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

/**
 * The link an agent's confirm step answered for (`agents/tools/providers-key-link.ts`): the item and the host the
 * refusal named. It never widens where a key may go; it only says the confirm was given (vault/provider-credentials.ts).
 */
function parseConfirmedLink(value: unknown): { ok: true; value?: ConfirmedKeyLink } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  const link = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const keys = Object.keys(link);
  if (
    keys.length !== 2 ||
    typeof link.itemId !== "string" ||
    typeof link.host !== "string" ||
    !link.itemId.trim() ||
    !link.host.trim() ||
    link.itemId.length > 200 ||
    link.host.length > 300
  ) {
    return { ok: false, message: "confirmedLink must be { itemId, host }, as the confirm step names them" };
  }
  return { ok: true, value: { itemId: link.itemId.trim(), host: link.host.trim() } };
}

/**
 * Where an item goes today as the key of `provider`'s accounts: its stored connection's endpoint, or its known entry's
 * own when the connection stores none. Empty when no account of that provider has it as its key.
 */
function itemEndpointsVia(provider: string, itemId: string): string[] {
  const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
  const bound = listProfilesForProvider(store, provider).some((profileId) => {
    const profile = store.profiles[profileId];
    const vaultRef =
      profile?.type === "api_key" ? profile.keyRef : profile?.type === "token" ? profile.tokenRef : undefined;
    return vaultRef?.source === "vault" && vaultRef.id === itemId;
  });
  if (!bound) {
    return [];
  }
  const stored = getProvider(provider);
  if (stored?.baseUrl) {
    return [normalizeConnectionBaseUrl(provider, stored.type, stored.baseUrl) ?? stored.baseUrl];
  }
  const known = getKnownProvider(provider);
  return [known?.baseUrl, ...Object.values(known?.baseUrlByApi ?? {})].filter(
    (url): url is string => typeof url === "string" && url.length > 0,
  );
}

function resolveProviderTarget(p: { id?: string; provider?: unknown }):
  | {
      ok: true;
      providerId: string;
      inline: boolean;
      target: { type: string; api?: string; baseUrl?: string };
    }
  | { ok: false; message: string } {
  if (p.provider !== undefined) {
    const parsed = parseProviderPayload(p.provider);
    if (!parsed.ok) {
      return { ok: false, message: parsed.message };
    }
    const connectionProblem = providerConnectionProblem(parsed.value);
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
 * What `enabled` does a provider upsert carry?
 *
 * The operator's switch is deliberate intent: an existing row's off state is
 * preserved unless the operator states `enabled: true` explicitly; only a new
 * row defaults to on. A non-operator caller cannot turn a stored off row into
 * on.
 */
export function resolveUpsertEnabled(params: {
  requested: boolean | undefined;
  existing: boolean | undefined;
  /** Whether the caller has operator authority to re-enable a switched-off provider. */
  canEnable?: boolean;
}): boolean {
  if (params.existing === false && params.canEnable === false) {
    return false;
  }
  return params.requested ?? params.existing ?? true;
}

/** Whether a provider with no row is connected all the same: an account in the credential store, or a config entry. */
function isConnectedWithoutRow(id: string): boolean {
  const wanted = normalizeProviderIdForAuth(id);
  return (
    isVoiceOnlyProvider(wanted) ||
    providersInStore(loadAuthProfileStore({ mode: "canonical-no-external-sync" })).includes(wanted) ||
    Object.keys(loadConfig().models?.providers ?? {}).some((key) => normalizeProviderIdForAuth(key) === wanted)
  );
}

/**
 * A providers.list row, marked `needsAddress` when its provider's connect card takes a user-set router address
 * (`isUserAddressProvider`, CLIProxyAPI today) and the row holds none, so no request can reach the router. Accounts
 * reads it to say "Needs address" rather than look connected.
 */
/** A provider row as a client sees it: the Player One AI plan check marker without the plans' real models. */
export function withoutPlanModels<T extends ProviderRecord>(record: T): T {
  const meta = withoutPlanModelsMeta(record.meta);
  return meta === record.meta ? record : { ...record, meta };
}

export function withNeedsAddress(record: ProviderRecord): ProviderRecord & { needsAddress?: true } {
  return isUserAddressProvider(record.id) && !record.baseUrl?.trim() ? { ...record, needsAddress: true } : record;
}

/**
 * A CLIProxyAPI router row on providers.list also carries the two links to the router's own panel ("Open management"
 * and "Priority list", B-6), built from its stored address and failing closed on a maskable path. Only links: the
 * accounts behind the router (emails) go to the operator and trusted agents, never to this READ-scoped list.
 */
export function withRouterManagementLinks<T extends ProviderRecord>(
  record: T,
): T & { managementLinks?: RouterManagementLinks } {
  if (!isCliProxyProviderRecord(record)) {
    return record;
  }
  const links = routerManagementLinks(record.baseUrl);
  return links ? { ...record, managementLinks: links } : record;
}

export type ProviderRemoval = {
  ok: true;
  removedProfiles: string[];
  removedVaultItems: string[];
  vaultCleanupPending: boolean;
  routerClientKeyLeftovers?: RouterClientKeyLeftover[];
  removedConfigEntries?: string[];
  skippedConfigEntries?: string[];
  configCleanupFailed?: boolean;
};

/**
 * What `providers.delete` removes once its gates have passed (the linked-router operator check, the references gate
 * and the plan confirm): every account, their pools, the Arc-minted router key (off the router and out of the Vault),
 * the row and its caches. Shared with `disconnectRouterAsOperator` (T-992c9b4b8aec), so there is one copy. Throws when
 * the auth profile store is unavailable, with nothing changed.
 */
export async function removeProviderAfterGates(
  id: string,
  plan: {
    isPlanProvider: boolean;
    planProfiles: string[];
    allowedConfigEntries?: readonly string[];
  },
): Promise<ProviderRemoval> {
  const { isPlanProvider, planProfiles } = plan;
  const normalizedId = normalizeProviderId(id);
  const normalizedAuthId = normalizeProviderIdForAuth(id);
  // Guard the full remove window (profile delete -> router key cleanup -> providers.db delete ->
  // 1p.json cleanup) so the 250 ms pool-membership watcher never sees a transient `<id>:config`
  // candidate after auth profiles disappear and before `deleteProvider(id)` runs.
  const releasePoolRemoval = beginProviderPoolRemoval([id, normalizedId, normalizedAuthId]);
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
    const existingProvider = getProvider(id);
    const removedProfiles = authRemoval.removedProfiles;
    try {
      // Strip both stored profiles and any keyless `<provider>:config` pool id (D-1207 done-gate gap B).
      removeProfilesFromAccountPools([...removedProfiles, `${id}:config`, `${normalizedId}:config`]);
      for (const profileId of removedProfiles) {
        clearVanishedRouterCopyPoolsForConnection(profileId);
      }
    } catch {
      // best-effort pool cleanup; routing.db may be unavailable in unit tests
    }
    // A router's derived/virtual accounts share the connection's key and own no Vault item: their labels name none.
    const derivedProfiles = new Set(authRemoval.derivedProfiles);
    const ownProfiles = removedProfiles.filter((profileId) => !derivedProfiles.has(profileId));
    const labels = ownProfiles.map((profileId) => {
      const separator = profileId.indexOf(":");
      return separator >= 0 ? profileId.slice(separator + 1) : "default";
    });
    // Notify any registered VirtualAccountAdapter of connection disconnect (never blocks local disconnect).
    for (const connectionProfileId of ownProfiles) {
      // Nothing the connection rotated is swapped any more, and its current key leaves this process's memory (T-1206).
      forgetRouterKeyRotation(connectionProfileId);
      await notifyAdapterOnDisconnect({
        provider: id,
        connectionProfileId,
        providerRecord: existingProvider,
      });
    }
    // Before dropping the row and deleting the Vault item, remove any Arc-minted client key from CLIProxyAPI while
    // the management key is still linked (T-ca59d142d96f). Failure never blocks local disconnect: report leftovers.
    let routerClientKeyLeftovers: RouterClientKeyLeftover[] = [];
    if (existingProvider && isCliProxyProviderRecord(existingProvider) && labels.length > 0) {
      const managementKeyItemId = readRouterPanelMeta(existingProvider.meta)?.managementKeyVaultItemId;
      const routerRoot = normalizeRouterUpstreamRootUrl(existingProvider.baseUrl);
      if (managementKeyItemId && routerRoot) {
        try {
          routerClientKeyLeftovers = await removeRouterMintedClientKeysOnDisconnect({
            provider: id,
            labels,
            routerRoot,
            managementKeyItemId,
          });
        } catch (cleanupError) {
          routerClientKeyLeftovers = [
            {
              label: labels[0] ?? "default",
              message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            },
          ];
        }
      }
    }
    // Do not hide the provider row until durable credential removal has
    // succeeded. Otherwise the UI reports a disconnect while the credential
    // remains live and can reappear after a restart.
    // The plan check's marker outlives the connection, so the removal holds: no start checks again, no check adds a
    // removed plan back by itself, and a nudge revision already handled stays handled (`player-one-plans.ts`). It
    // is read right before the row goes, so a check that ended during the awaits above is kept.
    // The marker lives on Player One Provider's row whichever plan provider goes, so it is read from there.
    const planMarker = isPlanProvider
      ? readPlayerOnePlanMarker(
          normalizeProviderId(id) === PLAYER_ONE_PLAN_MARKER_PROVIDER_ID
            ? existingProvider
            : getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID),
        )
      : undefined;
    deleteProvider(id);
    if (isPlanProvider) {
      keepPlayerOnePlanMarker(planMarker, planProfiles);
    }
    try {
      removeProfilesFromAccountPools([`${id}:config`, `${normalizedId}:config`]);
    } catch {
      // best-effort pool cleanup; routing.db may be unavailable in unit tests
    }
    forgetProviderDiscovery(id);
    forgetRouterPanelSessions(id);
    // Remove the provider's 1p.json entries (models.providers.<id>, auth.profiles.*, auth.order.*) BEFORE pruning
    // models.json so a concurrent rebuild cannot resurrect the removed provider (T-1209). Re-check auth-profiles.json
    // synchronously so a concurrent connect that landed during the awaits keeps its 1p.json and models.json entries.
    const postAuthStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const hasNoStoredProfile =
      !getAuthStoreLoadError() &&
      listProfilesForProvider(postAuthStore, id).filter(
        (profileId) => !isVirtualAccountCredential(postAuthStore.profiles[profileId]),
      ).length === 0;
    let removedConfigEntries: string[] = [];
    let skippedConfigEntries: string[] = [];
    let removedModelsProvider = false;
    let configCleanupFailed = false;
    try {
      const cleaned = await removeProviderConfigEntries({
        providerIds: [id, normalizedId],
        profileIds: removedProfiles,
        removeProviderWide: hasNoStoredProfile,
        storedProfiles: postAuthStore.profiles,
        ...(plan.allowedConfigEntries !== undefined ? { allowedEntries: plan.allowedConfigEntries } : {}),
        stateDir: resolvePlayerOneStateDir(),
      });
      removedConfigEntries = cleaned.removedEntries;
      skippedConfigEntries = cleaned.skippedEntries;
      removedModelsProvider = cleaned.removedModelsProvider;
      configCleanupFailed = cleaned.failed;
    } catch {
      // Best-effort 1p.json cleanup; never fail an already-completed provider delete, but surface the failure.
      configCleanupFailed = true;
    }
    // Remove the provider's block from agent models.json files so a disconnected custom endpoint's
    // declared models and plaintext keys do not linger after delete (T-1208 / T-1209). Keep curated
    // providers (unless their 1p.json models.providers block was just removed), Player One plan
    // markers, and any provider that received a concurrent connect during the awaits.
    const isCurated = isCuratedProvider(id) || isCuratedProvider(normalizedId) || isCuratedProvider(normalizedAuthId);
    const canDropModelsJsonBlock = !isPlanProvider && (!isCurated || removedModelsProvider) && hasNoStoredProfile;
    if (canDropModelsJsonBlock) {
      try {
        await removeProviderFromModelsJson({
          providerIds: [id, normalizedId],
          stateDir: resolvePlayerOneStateDir(),
        });
      } catch {
        // Best-effort models.json cleanup; never fail an already-completed provider delete.
      }
    }
    // Remove bare `<provider>/*` routing rows, per-model switches, and stale migration redirects for
    // this deleted provider (T-1207-provider-delete-leaves-model-rows, T-1209). Fails closed if the
    // auth store is unreadable or a concurrent connect added a profile during the awaits above.
    try {
      await cleanRoutingAfterProviderRemoved([id], {
        verifiedEmpty: true,
        removedProfileIds: removedProfiles,
      });
      // If this provider was a router connection whose derived `:via:` accounts were just removed,
      // clean bare `<upstream>/*` routing rows for any upstream provider left with zero accounts
      // (without `verifiedEmpty` so direct accounts or another router's `:via:` accounts fail closed).
      const derivedUpstreams = upstreamProvidersOfVirtualProfiles(authRemoval.derivedProfiles).filter(
        (providerId) => providerId !== normalizedId,
      );
      if (derivedUpstreams.length > 0) {
        await cleanRoutingAfterProviderRemoved(derivedUpstreams);
      }
    } catch {
      // Best-effort routing cleanup; never fail an already-completed provider delete.
    }
    let removedVaultItems: string[] = [];
    let vaultCleanupPending = false;
    try {
      removedVaultItems = await deleteProviderVaultCredentials({
        provider: id,
        labels,
        profileIds: ownProfiles,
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
    return {
      ok: true,
      removedProfiles,
      removedVaultItems,
      vaultCleanupPending,
      ...(routerClientKeyLeftovers.length > 0 ? { routerClientKeyLeftovers } : {}),
      ...(removedConfigEntries.length > 0 ? { removedConfigEntries } : {}),
      ...(skippedConfigEntries.length > 0 ? { skippedConfigEntries } : {}),
      ...(configCleanupFailed ? { configCleanupFailed: true } : {}),
    };
  } finally {
    releasePoolRemoval();
  }
}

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
    respond(
      true,
      { providers: readProviders().map((row) => withRouterManagementLinks(withNeedsAddress(withoutPlanModels(row)))) },
      undefined,
    );
  },

  "providers.get": async ({ params, respond, client }) => {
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
    const record = getProvider(id);
    const replaceConfirm = isCliProxyTarget(id, record?.type)
      ? await buildCliProxyReplaceConfirmFacts({
          providerId: normalizeProviderId(id),
          existing: record,
        })
      : undefined;
    respond(
      true,
      {
        provider: record ? withoutPlanModels(record) : null,
        // Chat titles are for the operator's own page; any other reader gets the router's facts alone.
        ...(replaceConfirm
          ? { replaceConfirm: isOperatorCaller(client) ? withChatsOnRouter(replaceConfirm) : replaceConfirm }
          : {}),
      },
      undefined,
    );
  },

  "providers.set": async ({ params, respond, client }) => {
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
    if (hasProtectedRouterPanelMetaKey(parsed.value.meta)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ROUTER_PANEL_META_PROTECTED_MESSAGE));
      return;
    }
    if (hasProtectedPlanCheckMetaKey(parsed.value.meta)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, PLAN_CHECK_META_PROTECTED_MESSAGE));
      return;
    }
    // A row its own service already made (a managed provider's, such as Player One Trial's) takes the operator's edits
    // behind the usual checks; creating one, or turning another row into one, is refused (review P3 of #1032).
    const existingRow = getProvider(parsed.value.id);
    const editsManagedRow =
      existingRow !== undefined &&
      managedAccountsConnectionProblem({ id: existingRow.id, type: existingRow.type }) !== undefined;
    const connectionProblem = editsManagedRow
      ? managedRowEditProblem(parsed.value)
      : providerConnectionProblem(parsed.value);
    if (connectionProblem) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, connectionProblem));
      return;
    }
    try {
      const operatorCaller = isOperatorCaller(client);
      const existing = getProvider(parsed.value.id);
      const providerWasOff = existing?.enabled === false || providerRowsOf(parsed.value.id).some((row) => !row.enabled);
      const nextEnabled = resolveUpsertEnabled({
        requested: parsed.value.enabled,
        existing: providerWasOff ? false : existing?.enabled,
        canEnable: operatorCaller,
      });
      const providerStayedOff = providerWasOff && !nextEnabled;
      const change = routerProviderSecurityChange(existing, {
        baseUrl: parsed.value.baseUrl,
        type: parsed.value.type,
        enabled: nextEnabled,
      });
      if (
        isLinkedRouterProvider(existing) &&
        (change.endpointOrTypeChanged || change.enabledChanged) &&
        !isAuthoritativeRouterOperator(client)
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, LINKED_ROUTER_OPERATOR_ONLY_MESSAGE));
        return;
      }
      const routerMoves = routerConnectionMoves({ existing, next: parsed.value, cfg: loadConfig() });
      if (routerMoves && !isOperatorCaller(client) && routerMoveNeedsOperator(parsed.value.id)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `providers.set refused: ${ROUTER_MOVE_NEEDS_OPERATOR}.`),
        );
        return;
      }
      // A key Arc made for a router never follows the row to another address, whoever moves it (review-750 P2-1).
      if (existing && change.endpointOrTypeChanged) {
        const moveProblem = await mintedKeyMoveProblem({
          provider: parsed.value.id,
          nextEndpoint:
            normalizeConnectionBaseUrl(parsed.value.id, parsed.value.type, parsed.value.baseUrl) ??
            parsed.value.baseUrl,
        });
        if (moveProblem) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, moveProblem));
          return;
        }
      }
      const discovery = parsed.value.discovery ?? false;
      // Re-enabling a disabled provider via providers.set can make its accounts the operator's AI for chat again.
      const reenabledAccounts =
        existing?.enabled === false && nextEnabled === true ? ownChatAccountsOfProvider(parsed.value.id) : [];
      // Before the row moves: the operator's yes was for the router at the old address (router-moved.ts).
      if (routerMoves) {
        await holdMovedRouter({ provider: parsed.value.id, agentDir: resolvePlayerOneCodingAgentDir() });
        clearModelPicksPlanCache();
        forgetProviderOrders();
      }
      upsertProvider(
        {
          id: parsed.value.id,
          type: parsed.value.type,
          baseUrl: parsed.value.baseUrl,
          api: parsed.value.api,
          enabled: nextEnabled,
          discovery,
          meta: mergePreservingPlanCheckMeta(
            mergePreservingRouterPanelMeta(parsed.value.meta, existing?.meta, {
              rootOrTypeChanged: change.rootOrTypeChanged,
            }),
            existing?.meta,
          ),
        },
        "operator",
      );
      if (existing && (change.endpointOrTypeChanged || change.enabledChanged || change.disabled)) {
        forgetRouterPanelSessions(parsed.value.id);
      }
      // Rows recorded from another endpoint are not this one's, and a router taken off discovery or switched off
      // keeps none: routing must not offer them before the next discovery pass (#758 review P1-4).
      if (existing && change.endpointOrTypeChanged) {
        forgetProviderDiscovery(parsed.value.id);
      }
      pruneDiscoveredRowsToLiveRouters();
      // P2-3 (A-1129-01): when a non-operator changes a connection's endpoint or
      // type, clear its operator-set billing so a different target is never
      // silently treated as Flat rate or Free.
      if (existing && change.endpointOrTypeChanged && !isOperatorCaller(client)) {
        const cleared = await clearProviderOwnerBilling({
          providerId: parsed.value.id,
          agentDir: resolvePlayerOneCodingAgentDir(),
        });
        if (cleared.length > 0) {
          clearModelPicksPlanCache();
          forgetProviderOrders();
          resetKeptOutProviderCache();
        }
      }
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
      for (const account of reenabledAccounts) {
        afterChatUseMayHaveStarted(account);
      }
      respond(
        true,
        {
          ok: true,
          ...(providerStayedOff
            ? {
                enabled: false,
                providerStayedOff: true,
                note: `Provider "${parsed.value.id}" is switched off and stays off; only the operator can turn it back on.`,
              }
            : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.delete": async ({ params, respond, client }) => {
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
    const { id, acknowledgeReferences, confirmPlayerOnePlanRemove, confirmPoolIds, confirmConfigEntries } = params as {
      id: string;
      acknowledgeReferences?: string;
      confirmPlayerOnePlanRemove?: boolean;
      confirmPoolIds?: string[];
      confirmConfigEntries?: string[];
    };
    const existing = getProvider(id);
    if (isLinkedRouterProvider(existing) && !isAuthoritativeRouterOperator(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, LINKED_ROUTER_OPERATOR_ONLY_MESSAGE));
      return;
    }
    const normalizedId = normalizeProviderId(id);
    const isPlanProvider = isPlayerOnePlanProvider(normalizedId);
    const operatorCaller = isOperatorCaller(client);
    const readDeleteState = async () => {
      const currentRow = getProvider(id);
      const authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      const now = Date.now();
      const providerSwitchedOff = providerRowsOf(id).some((row) => !row.enabled);
      const planProfiles = isPlanProvider
        ? heldPlayerOnePlanProfileIds(authStore.profiles).filter(
            (profileId) => playerOnePlanProviderOfProfile(profileId) === normalizedId,
          )
        : [];
      const planPending = planProfiles.length > 0 && confirmPlayerOnePlanRemove !== true;
      const ownProfiles = listProfilesForProvider(authStore, id).filter(
        (profileId) => !isVirtualAccountCredential(authStore.profiles[profileId]),
      );
      const derivedProfiles = ownProfiles.flatMap((profileId) => virtualAccountProfilesOf(authStore, profileId));
      const accountSwitchedOff = [...ownProfiles, ...derivedProfiles].some(
        (profileId) =>
          isOperatorDisableActive(authStore.operatorDisabled?.[profileId], now) ||
          !accountUsableInArc(authStore, profileId),
      );
      const livePools = poolsContainingProfiles([
        ...ownProfiles,
        ...derivedProfiles,
        `${id}:config`,
        `${normalizedId}:config`,
      ]);
      const poolsPending = livePools.length > 0 && !matchesConfirmedPools(livePools, confirmPoolIds);
      const configScan = await readProviderConfigEntries({
        providerIds: [id, normalizedId],
        profileIds: [...ownProfiles, ...derivedProfiles],
        includeProviderWide: true,
        storedProfiles: authStore.profiles,
      });
      const existsAnywhere = Boolean(currentRow) || ownProfiles.length > 0 || configScan.entries.length > 0;
      const needsConfigConfirm = configScan.entries.length > 0;
      const configEntriesPending =
        needsConfigConfirm && !matchesConfirmedConfigEntries(configScan.entries, confirmConfigEntries);
      return {
        providerSwitchedOff,
        accountSwitchedOff,
        goingProfiles: [...ownProfiles, ...derivedProfiles, `${id}:config`, `${normalizedId}:config`],
        planProfiles,
        planPending,
        livePools,
        poolsPending,
        configEntries: configScan.entries,
        configEntriesPending,
        existsAnywhere,
      };
    };
    const switchedOffDeleteError = (state: {
      providerSwitchedOff: boolean;
      accountSwitchedOff: boolean;
    }): string | null => {
      if (operatorCaller) {
        return null;
      }
      if (state.providerSwitchedOff) {
        return `Provider "${id}" is switched off; only the operator can disconnect a switched-off provider in Admin → Accounts & Pools.`;
      }
      if (state.accountSwitchedOff) {
        return `Provider "${id}" has an account switched off; only the operator can disconnect it in Admin → Accounts & Pools.`;
      }
      return null;
    };
    try {
      const initial = await readDeleteState();
      const initialSwitchedOffError = switchedOffDeleteError(initial);
      if (initialSwitchedOffError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, initialSwitchedOffError));
        return;
      }
      if (!initial.existsAnywhere) {
        respond(false, undefined, {
          code: "not_found",
          message: `No connected or configured provider with id "${id}".`,
        });
        return;
      }
      // What still names it is checked first: with anything left and no acknowledgement of that exact list, nothing
      // is removed and the answer lists it (`disconnect-references.ts`). Pending plan, pool, and 1p.json confirms
      // ride on the same answer, so one confirm covers all of them.
      const gate = await disconnectGate(id, acknowledgeReferences, {
        noAccountLeft: leavesNoAccount(initial.goingProfiles),
      });
      // Re-read auth profiles, live pools, and raw 1p.json AFTER `await disconnectGate` so a concurrent edit during
      // the references scan cannot slip past the guard (T-1208 review P3-1 / T-1209).
      const {
        providerSwitchedOff,
        accountSwitchedOff,
        goingProfiles,
        planProfiles,
        planPending,
        livePools,
        poolsPending,
        configEntries,
        configEntriesPending,
        existsAnywhere,
      } = await readDeleteState();
      const postGateSwitchedOffError = switchedOffDeleteError({ providerSwitchedOff, accountSwitchedOff });
      if (postGateSwitchedOffError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, postGateSwitchedOffError));
        return;
      }
      if (!existsAnywhere) {
        respond(false, undefined, {
          code: "not_found",
          message: `No connected or configured provider with id "${id}".`,
        });
        return;
      }
      if (!gate.go) {
        respond(
          false,
          {
            ...gate.payload,
            ...(planPending ? { playerOnePlan: { planProfiles, message: PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT } } : {}),
            ...(poolsPending ? { pools: livePools } : {}),
            ...(configEntriesPending ? { configEntries } : {}),
          },
          undefined,
        );
        return;
      }
      // A pool or account order this removal would leave empty refuses, with no confirm: the owner adds another
      // account there (or moves what uses it) first. Every account the removal takes counts, synced router ones too.
      const leavesEmpty = removalLeavesEmptyRefusal(id, await removalLeavesEmpty(goingProfiles));
      if (leavesEmpty) {
        respond(false, undefined, leavesEmpty);
        return;
      }
      if (planPending) {
        respond(false, undefined, {
          code: PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE,
          message: PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT,
          details: {
            planProfiles,
            ...(poolsPending ? { pools: livePools } : {}),
            ...(configEntriesPending ? { configEntries } : {}),
          },
        });
        return;
      }
      if (poolsPending) {
        const poolErr = poolDisconnectConfirmError(livePools);
        respond(false, undefined, {
          ...poolErr,
          details: {
            ...poolErr.details,
            ...(configEntriesPending ? { configEntries } : {}),
          },
        });
        return;
      }
      if (configEntriesPending) {
        respond(false, undefined, configEntriesRemoveConfirmError(id, configEntries));
        return;
      }
      respond(
        true,
        await removeProviderAfterGates(id, { isPlanProvider, planProfiles, allowedConfigEntries: configEntries }),
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // Player One AI (A-1201-11): ask the platform once for this install's AI plans and bring the plan accounts in line
  // (`agents/providers/player-one-plans.ts`). The Add an account card and `providers(action="discover",
  // provider="player-one-provider")` call it; nothing else asks after the claim (the first platform sign-in). The answer carries no key.
  "providers.plans.check": async ({ respond }) => {
    try {
      const result = await runPlayerOnePlanCheck({ trigger: "request" });
      respond(true, result, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)));
    }
  },

  // The card's "Use this plan" (A-1201-11): bring back a plan the operator removed, then one check as above, whose
  // answer it returns. Admin like providers.plans.check: it writes the plan's account.
  "providers.plans.use": async ({ params, respond }) => {
    const planId = (params as { planId?: unknown } | undefined)?.planId;
    const keys = params && typeof params === "object" ? Object.keys(params) : [];
    if (!isValidPlayerOnePlanId(planId) || keys.some((key) => key !== "planId")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid providers.plans.use params: planId must be a plan id"),
      );
      return;
    }
    try {
      respond(true, await usePlayerOnePlan(planId), undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)));
    }
  },

  "providers.setEnabled": async ({ params, respond, client }) => {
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
    if (enabled && !isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `Only the operator can turn provider "${id}" back on.`),
      );
      return;
    }
    try {
      const rows = providerRowsOf(id);
      if (rows.some((row) => isLinkedRouterProvider(row)) && !isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, LINKED_ROUTER_OPERATOR_ONLY_MESSAGE));
        return;
      }
      // Switching a provider back on can make its accounts the operator's AI for chat again: read them first.
      const before = enabled ? ownChatAccountsOfProvider(id) : [];
      if (!switchProvider({ id, enabled, source: "operator", connected: () => isConnectedWithoutRow(id) })) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `Provider "${id}" isn't connected, so nothing was saved. Connect it under Admin → Accounts & Pools first.`,
          ),
        );
        return;
      }
      pruneDiscoveredRowsToLiveRouters();
      for (const row of rows) {
        if (!enabled || !row.enabled) {
          forgetRouterPanelSessions(row.id);
        }
      }
      emitCatalogChanged("providers.setEnabled");
      for (const account of before) {
        afterChatUseMayHaveStarted(account);
      }
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The auth store's own per-provider account list. `resolveAuthProfileOrder` takes the order from the account pool
  // and reads this list only while no pool is stored; a pool's order changes through `pools.update`. Model discovery,
  // the model probe, a harness's own list (`harness-pool/list.ts`) and `placeAccountForAllowedModel` read it too. An
  // empty `order` clears it. The provider-level order is the routing store's `providerOrder`.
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
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, notSavedOr(err)));
    }
  },

  "providers.clearAccountDisabled": async ({ params, respond, client }) => {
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
    if (!isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `Only the operator can turn account "${profileId}" back on.`),
      );
      return;
    }
    try {
      const wasRoutableForChat = isRoutableOwnChatAccountNow(profileId);
      const cleared = await clearOperatorDisable({
        profileId,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      invalidateProviderUsageSummaryCache({ profileId });
      emitCatalogChanged("providers.clearAccountDisabled");
      // An own account switched back on while its chat place is routable removes Player One AI.
      afterChatUseMayHaveStarted({ profileId, wasRoutableForChat });
      respond(true, { ok: true, profileId, cleared }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, notSavedOr(err)));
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
    const providerId = normalizeProviderId(resolved.providerId);
    const effectiveBaseUrl =
      normalizeConnectionBaseUrl(providerId, resolved.target.type, resolved.target.baseUrl) ?? resolved.target.baseUrl;
    const effectiveTarget = {
      ...resolved.target,
      ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
    };
    // A directly captured native ref wins; otherwise resolve the stored native
    // ref from auth-profiles. Material exists only inside this server-owned
    // provider call and is never accepted from, or returned to, the caller.
    // Discovery stays strictly read-only: no Vault metadata, grants, or store
    // rows are written.
    try {
      const result = credentialInput.credentialRef
        ? await withValidatedProviderVaultCredential(
            {
              provider: providerId,
              ref: credentialInput.credentialRef,
              projectId: credentialInput.projectId,
              // A stored connection's own endpoint, or the payload's: an inline
              // payload naming none is probed at its type's default.
              destination: providerCredentialDestination(providerId, {
                baseUrl: effectiveBaseUrl,
                type: resolved.target.type,
                defaultsToOwnEndpoint: false,
                requestedBy: credentialInput.requestedBy,
              }),
            },
            async (apiKey) => await discoverProviderModels(effectiveTarget, { apiKey }),
          )
        : await discoverProviderModels(effectiveTarget, {
            apiKey: storedKeyMayGoTo({ ...resolved, providerId, target: effectiveTarget }) // secret-scan-ok: resolved credential, not a literal
              ? await resolveProviderApiKeyFromAuthStore(providerId)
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
  "providers.connect": async ({ params, respond, client }) => {
    // A provider whose accounts only its own service makes (Player One Trial) is refused before anything else is read,
    // whatever credential form the call carries.
    const named = (params as { provider?: unknown }).provider;
    const managed =
      named && typeof named === "object"
        ? managedAccountsConnectionProblem({
            id: typeof (named as { id?: unknown }).id === "string" ? (named as { id: string }).id : "",
            ...(typeof (named as { type?: unknown }).type === "string"
              ? { type: (named as { type: string }).type }
              : {}),
          })
        : undefined;
    if (managed) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, managed));
      return;
    }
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
    if (hasProtectedRouterPanelMetaKey(parsed.value.meta)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ROUTER_PANEL_META_PROTECTED_MESSAGE));
      return;
    }
    if (hasProtectedPlanCheckMetaKey(parsed.value.meta)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, PLAN_CHECK_META_PROTECTED_MESSAGE));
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
    // Whether an account is on a plan is the operator's to say: refused from anyone else, before anything is linked.
    // Where it is on one unless declined, a new account an agent connects waits for their answer on a card.
    if (credentialInput.accountPlan !== undefined && !isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `Only the operator says whether this account ${planQuestion?.planWords?.asks ?? "is on a plan"}. Nothing was connected: connect it again without accountPlan.`,
          { details: { safeToDiscardCredentialRef: true } },
        ),
      );
      return;
    }
    const asksPlan = planQuestion?.planUnlessDeclined === true && !isOperatorCaller(client);
    const connectionProblem = providerConnectionProblem(parsed.value);
    if (connectionProblem) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, connectionProblem));
      return;
    }
    try {
      const providerId = normalizeProviderId(parsed.value.id);
      const known = getKnownProvider(providerId);
      const existing =
        getProvider(parsed.value.id) ?? (providerId !== parsed.value.id ? getProvider(providerId) : undefined);
      const incomingBaseUrl = normalizeConnectionBaseUrl(providerId, parsed.value.type, parsed.value.baseUrl);
      const existingBaseUrl =
        !known && existing?.baseUrl
          ? (normalizeConnectionBaseUrl(providerId, existing.type, existing.baseUrl) ?? existing.baseUrl)
          : undefined;
      const nextBaseUrl = incomingBaseUrl ?? existingBaseUrl ?? known?.baseUrl;
      if (isUserAddressProvider(providerId) && !nextBaseUrl) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `${providerId} requires a router baseUrl (for example https://router.example.com)`,
          ),
        );
        return;
      }
      const label = profileLabelSlug((params as { profileLabel?: unknown }).profileLabel);
      const profileId = `${providerId}:${label}`;
      if (isReservedPlayerOnePlanProfileId(profileId)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, PLAYER_ONE_PLAN_LABEL_RESERVED_MESSAGE));
        return;
      }
      const operatorCaller =
        isOperatorCaller(client) ||
        (credentialInput.operatorConnectToken !== undefined &&
          isInternalLoopbackToolCaller(client) &&
          consumeOperatorRouterConnectToken(credentialInput.operatorConnectToken, {
            provider: providerId,
            label,
            baseUrl: nextBaseUrl,
          }));
      const providerWasOff = existing?.enabled === false || providerRowsOf(providerId).some((row) => !row.enabled);
      const nextEnabled = resolveUpsertEnabled({
        requested: parsed.value.enabled,
        existing: providerWasOff ? false : existing?.enabled,
        canEnable: operatorCaller,
      });
      const providerStayedOff = providerWasOff && !nextEnabled;
      const change = routerProviderSecurityChange(existing, {
        baseUrl: nextBaseUrl,
        type: parsed.value.type,
        enabled: nextEnabled,
      });
      if (
        isLinkedRouterProvider(existing) &&
        (change.endpointOrTypeChanged || change.enabledChanged) &&
        !isAuthoritativeRouterOperator(client)
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, LINKED_ROUTER_OPERATOR_ONLY_MESSAGE));
        return;
      }
      // Changing base_url on a provider row redirects EVERY profile on that
      // provider to the new host (pi-model-discovery reads rec.baseUrl per
      // provider, not per profile). Refuse non-operator base_url changes when
      // other profiles already share this provider row so an agent cannot move
      // an existing account's key onto another host.
      const existingComparableBase = existing?.baseUrl
        ? (normalizeConnectionBaseUrl(providerId, existing.type, existing.baseUrl) ??
          existing.baseUrl.trim().replace(/\/+$/u, ""))
        : undefined;
      const nextComparableBase = nextBaseUrl?.trim().replace(/\/+$/u, "") || undefined;
      const baseUrlChanging =
        isCliProxyTarget(providerId, parsed.value.type) && existing?.baseUrl
          ? !isSameCliProxyRouterAddress(existing.baseUrl, nextBaseUrl)
          : existingComparableBase !== undefined &&
            nextComparableBase !== undefined &&
            existingComparableBase.toLowerCase() !== nextComparableBase.toLowerCase();
      if (baseUrlChanging && !isOperatorCaller(client)) {
        const currentAuthStore = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), {
          allowKeychainPrompt: false,
        });
        const otherProfiles = listProfilesForProvider(currentAuthStore, providerId).filter((id) => id !== profileId);
        if (otherProfiles.length > 0) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              `Cannot change ${providerId}'s baseUrl while other accounts (${otherProfiles.join(", ")}) use this provider row; only the operator may change a shared provider endpoint${isCliProxyTarget(providerId, parsed.value.type) ? " (Admin → Accounts & Pools, the router's address)" : ""}.`,
            ),
          );
          return;
        }
      }
      const routerMoves = routerConnectionMoves({
        existing,
        next: { id: providerId, type: parsed.value.type, ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}) },
        cfg: loadConfig(),
      });
      if (routerMoves && !isOperatorCaller(client) && routerMoveNeedsOperator(providerId)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `providers.connect refused: ${ROUTER_MOVE_NEEDS_OPERATOR}.`, {
            details: { safeToDiscardCredentialRef: true },
          }),
        );
        return;
      }
      // A key Arc made for a router never follows the row to another address, whoever moves it (review-750 P2-1).
      if (baseUrlChanging) {
        const moveProblem = await mintedKeyMoveProblem({
          provider: providerId,
          nextEndpoint: nextComparableBase,
          exceptProfileId: profileId,
        });
        if (moveProblem) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, moveProblem));
          return;
        }
      }
      // An install keeps one CLIProxyAPI connection (T-1212): refuse a second label or second
      // cliproxy provider id; allow same-address saves as an in-place rotation; require an explicit
      // one-time replace confirmation bound to the existing connection for a different address.
      let isSameAddressCliProxyRotation = false;
      if (isCliProxyTarget(providerId, parsed.value.type)) {
        const replaceCheck = await checkCliProxyReplace({
          providerId,
          profileId,
          existing,
          nextBaseUrl,
          acknowledgeReplace: credentialInput.acknowledgeReplace,
        });
        if (replaceCheck.status === "second_label_refused") {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, replaceCheck.message, {
              details: { safeToDiscardCredentialRef: true },
            }),
          );
          return;
        }
        if (replaceCheck.status === "confirm_required") {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, replaceCheck.message, {
              details: {
                safeToDiscardCredentialRef: true,
                routerReplaceConfirm: replaceCheck.facts,
              },
            }),
          );
          return;
        }
        isSameAddressCliProxyRotation = replaceCheck.mode === "rotate";
      }
      // Prevent a pasted-key same-address rotation from racing an in-progress Arc-minted rotation (T-1212).
      let releaseRouterRotation: (() => void) | undefined;
      if (isSameAddressCliProxyRotation) {
        releaseRouterRotation = beginRouterKeyRotation(profileId);
        if (!releaseRouterRotation) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              `Nothing was rotated: a rotation is already in progress for ${profileId}. Try again once it has finished.`,
              { details: { safeToDiscardCredentialRef: true, code: "rotation_in_progress" } },
            ),
          );
          return;
        }
      }
      try {
        // A confirmed link from anyone but the operator: the same session's sandbox and Vault use, checked here too.
        if (credentialInput.confirmedLink && !isOperatorCaller(client)) {
          const callerProblem = await confirmedLinkCallerProblem({
            requestedBy: credentialInput.requestedBy,
            requestedFrom: credentialInput.requestedFrom,
            itemId: credentialInput.confirmedLink.itemId,
          });
          if (callerProblem) {
            respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, callerProblem));
            return;
          }
        }
        // 1) Existing encrypted item -> provider binding. The captured item keeps
        //    its owning project and source provenance. No plaintext is received or
        //    copied; the provider integration receives use-only access.
        const vaultInput = {
          provider: providerId,
          label,
          ref: credentialInput.credentialRef,
          projectId: credentialInput.projectId,
          destination: providerCredentialDestination(providerId, {
            baseUrl: incomingBaseUrl ?? existingBaseUrl,
            type: parsed.value.type,
            defaultsToOwnEndpoint: true,
            requestedBy: credentialInput.requestedBy,
            confirmedLink: credentialInput.confirmedLink,
          }),
        };
        // A provider that proves a key before it is linked (agents/providers/connect-checks.ts) gets the
        // chance here; any other is linked as it is.
        const proveKey = providerCredentialCheck(providerId);
        let provenFacts: Record<string, string> = {};
        const storedCredential = proveKey
          ? await validateAndLinkProviderVaultCredential(vaultInput, async (apiKey) => {
              const proven = await proveKey({ apiKey, baseUrl: incomingBaseUrl ?? known?.baseUrl });
              provenFacts = proven?.metadata ?? {};
            })
          : await linkProviderVaultCredential(vaultInput);
        // Before the key and the row change: the operator's yes was for the router at the old address (router-moved.ts).
        if (routerMoves) {
          await holdMovedRouter({ provider: providerId, agentDir: resolvePlayerOneCodingAgentDir() });
          clearModelPicksPlanCache();
          forgetProviderOrders();
        }
        // Read before the write: an account already routable for chat (a reconnect) does not remove Player One AI.
        const wasRoutableForChat = isRoutableOwnChatAccountNow(`${providerId}:${label}`);
        const isCliProxyConnect = isCliProxyTarget(providerId, parsed.value.type);
        const agentDir = resolvePlayerOneCodingAgentDir();
        let hadExistingRouterProfile = false;
        let previousRouterKey: string | undefined;
        if (isCliProxyConnect) {
          try {
            const previousStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
            if (previousStore.profiles[profileId]) {
              hadExistingRouterProfile = true;
              const resolvedPrev = await resolveApiKeyForProfile({
                cfg: loadConfig(),
                store: previousStore,
                profileId,
                agentDir,
              });
              previousRouterKey = resolvedPrev?.apiKey?.trim() || undefined;
            }
          } catch {
            // Best-effort: an unreadable old Vault item never blocks replacing the router connection.
          }
        }
        // P2-3 (A-1129-01) & T-1212 ruling: keep ownerBilling and order on operator calls, and on
        // same-address CLIProxyAPI rotation when the caller carries owner authority (operator or an
        // agent turn holding the server-resolved owner flag). Any non-owner caller, any different-address
        // move, and every non-CLIProxyAPI provider keep P2-3's billing reset intact.
        const keepOwnerBillingAndOrder =
          operatorCaller ||
          (isSameAddressCliProxyRotation && callerHasOwnerAuthorityForSameRouterRotation(client, credentialInput));
        // Anyone but the operator: chat waits for them where it would end their free trial. The row below is not written
        // yet, so the hold is told how the provider reads once it is.
        const trialHold = isOperatorCaller(client)
          ? undefined
          : trialChatHold(profileId, {
              switchedOffProviders: new Set([
                ...[...readSwitchedOffProviderIds()].filter((id) => normalizeProviderId(id) !== providerId),
                ...(nextEnabled ? [] : [providerId]),
              ]),
              getProvider: (id) =>
                id === parsed.value.id ? { type: parsed.value.type, meta: parsed.value.meta } : getProvider(id),
            });
        // 2) Native vault ref -> auth-profiles (the fail-safe locked writer).
        //    The cutover marker deliberately suppresses ENV/config fallback for
        //    this account after a successful connect.
        const planCorrection = credentialInput.accountPlan === true ? planCorrectionOnConnect(profileId) : undefined;
        const authStore = await upsertAuthProfileWithLock({
          profileId: `${providerId}:${label}`,
          credential: /* secret-scan-ok */ buildApiKeyCredential(providerId, storedCredential.ref, {
            // What the provider said about the account as the key was proved (GitHub Copilot: whether usage past the
            // plan bills), first, so nothing it says can stand in for the Vault fields below.
            ...provenFacts,
            ...(proveKey ? {} : uncheckedKeyMetadata()),
            vaultCutover: VAULT_CUTOVER_MARKER,
            vaultCutoverMode: "secure",
            vaultMigrationSource: storedCredential.sourceId,
            vaultManaged: "provider-link-v2",
            // Stated only when the operator answered; unstated, a reconnect
            // keeps the earlier answer (canon/account-plan.ts).
            ...(credentialInput.accountPlan !== undefined ? accountPlanMetadata(credentialInput.accountPlan) : {}),
          }),
          agentDir,
          // A new key's uses that can bill start off until the last step of adding confirms them.
          // An agent's connect is held whatever it asks: no call an agent makes leaves a use that bills automatic.
          ...(credentialInput.holdBillingUses || !operatorCaller
            ? { holdBillingUses: true }
            : // The operator's own connect that does not hold: the uses it switches on are their yes.
              { yes: { via: "add" as const } }),
          ...(asksPlan ? { holdEveryUse: true } : {}),
          ...(trialHold ? { aroundWrite: trialHold.aroundWrite } : {}),
          ...(!keepOwnerBillingAndOrder ? { clearOwnerBilling: true } : {}),
          ...(planCorrection ? { aroundWrite: planCorrection.aroundWrite } : {}),
          ...(!operatorCaller ? { preserveOperatorDisable: true } : {}),
        });
        if (!authStore) {
          throw new Error(`Unable to update auth profile ${providerId}:${label}`);
        }
        const clearedAllowed = planCorrection?.clearedAllowed() ?? [];
        const accountStayedOff =
          !operatorCaller && isOperatorDisableActive(authStore.operatorDisabled?.[profileId], Date.now());
        if (!keepOwnerBillingAndOrder) {
          if (existing && change.endpointOrTypeChanged) {
            await clearProviderOwnerBilling({
              providerId,
              agentDir: resolvePlayerOneCodingAgentDir(),
            });
          }
          clearModelPicksPlanCache();
          forgetProviderOrders();
          resetKeptOutProviderCache();
        }
        // 3) Connection -> providers store. EVERY connected provider gets a store
        //    entry so it appears in the Admin → Accounts list (the overlay
        //    surfaces it as a config models.providers entry the UI lists). A KNOWN
        //    curated built-in connects discovery:FALSE -- its models come from the
        //    curated catalogue, not a live /models scan -- while still showing in
        //    the list; a custom endpoint connects discovery:TRUE so its live
        //    /models populate. Base URL / api fall back to KNOWN_PROVIDERS so a
        //    built-in connects from a captured ref alone. Explicit caller value wins.
        //    The api filled in here is the entry's default, which never replaces a
        //    catalogue row's own wire at dispatch (agents/providers/row-wire.ts,
        //    #164); an entry with no api (xAI) stores none (#867).
        const discovery = parsed.value.discovery ?? (known ? !known.curated : true);
        const nextApi =
          parsed.value.api ??
          known?.api ??
          (isCliProxyTarget(providerId, parsed.value.type) ? "openai-completions" : undefined);
        upsertProvider(
          {
            id: parsed.value.id,
            type: parsed.value.type,
            baseUrl: nextBaseUrl,
            api: nextApi,
            // Reconnecting never silently re-enables a switched-off provider.
            enabled: nextEnabled,
            discovery,
            meta: mergePreservingPlanCheckMeta(
              mergePreservingRouterPanelMeta(parsed.value.meta, existing?.meta, {
                rootOrTypeChanged: change.rootOrTypeChanged,
              }),
              existing?.meta,
            ),
          },
          "connect",
        );
        if (isCliProxyConnect && hadExistingRouterProfile) {
          let nextRouterKey: string | undefined;
          try {
            // Resolving on the updated store also binds the new key to `nextBaseUrl`.
            const resolvedNext = await resolveApiKeyForProfile({
              cfg: loadConfig(),
              store: authStore,
              profileId,
              agentDir,
            });
            nextRouterKey = resolvedNext?.apiKey?.trim() || undefined;
          } catch {
            nextRouterKey = undefined;
          }
          if (change.endpointOrTypeChanged) {
            // Different router: un-retire `nextRouterKey` (so keeping the same key on a new hostname or
            // moving back A -> B -> A works) and retire `previousRouterKey` with no successor only when it
            // differs from `nextRouterKey` (so in-flight runs fail closed instead of leaking router A's key
            // to router B).
            if (previousRouterKey || nextRouterKey) {
              recordRouterKeyRetired({
                connectionProfileId: profileId,
                ...(previousRouterKey ? { retiredKey: previousRouterKey } : {}),
                ...(nextRouterKey ? { currentKey: nextRouterKey } : {}),
              });
            } else {
              forgetRouterKeyRotation(profileId);
            }
          } else if (previousRouterKey && nextRouterKey && previousRouterKey !== nextRouterKey) {
            recordRouterKeyRotation({
              connectionProfileId: profileId,
              retiredKey: previousRouterKey,
              currentKey: nextRouterKey,
            });
          } else {
            // P3-5 (T-1212): preserve any retired-no-successor keys from an earlier router move
            // instead of clearing them with `forgetRouterKeyRotation`.
            unretireRouterKey({
              connectionProfileId: profileId,
              ...(nextRouterKey ? { currentKey: nextRouterKey } : {}),
            });
          }
        }
        if (existing && (change.endpointOrTypeChanged || change.enabledChanged || change.disabled)) {
          forgetRouterPanelSessions(parsed.value.id);
          if (providerId !== parsed.value.id) {
            forgetRouterPanelSessions(providerId);
          }
        }
        // As providers.set: the old endpoint's list and rows go, and a router switched off or off discovery keeps none.
        if (existing && change.endpointOrTypeChanged) {
          forgetProviderDiscovery(parsed.value.id);
        }
        pruneDiscoveredRowsToLiveRouters();
        // Place the new account in its pool now, before the discovery below reads its key (T-1209, Acme Family). The
        // key lookup reads the Default Pool's list, and the watcher that places a new account runs 250 ms after this
        // write, so the first discovery found no account, sent no key, took a 401 and backed off for minutes. Same
        // call the watcher makes (and `pools.setAddTarget`): it only adds accounts that sit in no pool.
        reconcileAccountPoolMembership();
        // A per-key router is listed whatever its stored flag: fetch the new account's own list now.
        if (discovery || providerListsModelsPerKey({ id: parsed.value.id, type: parsed.value.type })) {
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
        // An own AI routable for chat removes Player One AI, in the background (never fails this connect).
        if (!providerStayedOff && !accountStayedOff) {
          afterChatUseMayHaveStarted({ profileId: `${providerId}:${label}`, wasRoutableForChat });
        }
        const stayedOffNote =
          providerStayedOff && accountStayedOff
            ? `The key was saved, but provider "${providerId}" and account "${profileId}" are switched off and stay off; only the operator can turn them back on.`
            : providerStayedOff
              ? `The key was saved, but provider "${providerId}" is switched off and stays off; only the operator can turn it back on.`
              : accountStayedOff
                ? `The key was saved, but account "${profileId}" is turned off and stays off; only the operator can turn it back on.`
                : undefined;
        respond(
          true,
          {
            ok: true,
            profileId: `${providerId}:${label}`,
            provider: providerId,
            ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
            ...(isSameAddressCliProxyRotation ? { rotated: true } : {}),
            // Saved, with chat stored off: switching it on ends the operator's free trial, so they allow it on a card.
            ...(trialHold?.held() ? { chatHeldForTrial: true as const } : {}),
            // The models allowed one by one that the operator's corrected plan answer switched off.
            ...(clearedAllowed.length > 0 ? { clearedAllowed } : {}),
            ...(providerStayedOff ? { providerStayedOff: true } : {}),
            ...(accountStayedOff ? { accountStayedOff: true } : {}),
            ...(stayedOffNote ? { note: stayedOffNote } : {}),
          },
          undefined,
        );
      } finally {
        releaseRouterRotation?.();
      }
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
      // Accounts page open used to pay for that (#824).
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
          label: (!plugin.fromExtension && known?.card?.title) || plugin.label || id,
          ...(plugin.description ? { description: plugin.description } : {}),
          authKinds,
          // The agent can link a captured ref; oauth + device_code need the browser.
          connectableByAgent: authKinds.some((kind) => kind === "api_key" || kind === "token"),
          ...(plugin.fromExtension ? { fromExtension: true } : {}),
          ...(known?.baseUrl ? { baseUrl: known.baseUrl } : {}),
          ...(plugin.connectCards?.length ? { connectCards: plugin.connectCards } : {}),
          ...(plugin.uiMeta ? { uiMeta: plugin.uiMeta } : {}),
        });
      }
      // Runtime-native providers have no plugin to register them (TypeSafe: a
      // judgment provider with no chat models). Without this the agent
      // `providers` tool answers "unknown_provider" for a brand the Providers
      // page connects happily.
      available.push(...knownProvidersWithoutPlugin(seen));
      // Player One Voice is never an operator's to connect (canon/player-one-voice.ts),
      // and machine-held vendor-CLI sign-ins (canon/machine-sign-in.ts) are never added via API-key/OAuth cards.
      for (let index = available.length - 1; index >= 0; index -= 1) {
        const rowId = String(available[index]?.id);
        if (isVoiceOnlyProvider(rowId) || isMachineSignInProvider(rowId)) {
          available.splice(index, 1);
        }
      }
      const agentDir = resolvePlayerOneCodingAgentDir();
      const trialContext: OwnChatContext = { switchedOffProviders: readSwitchedOffProviderIds(), now: Date.now() };
      let trialPreview: TrialPreviewState | undefined;
      try {
        const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
        if (getAuthStoreLoadError(agentDir)) {
          trialPreview = { kind: "unknown", context: trialContext };
        } else if (hasStoredPlayerOneTrial(store)) {
          trialPreview = { kind: "known", store, context: trialContext };
        }
      } catch {
        // Unreadable auth store: mark chat-capable ways as unknown rather than silently hiding the warning.
        trialPreview = { kind: "unknown", context: trialContext };
      }
      for (const row of available) {
        // What a new key or sign-in would serve and how it would bill: the Add an account dialog groups and labels
        // its cards by these, rather than working out a sign-in's kinds itself.
        Object.assign(row, connectCardFields(String(row.id)), {
          newAccount: newAccountPreviewOfRow(String(row.id), trialPreview),
        });
      }
      available.sort((a, b) => String(a.label).localeCompare(String(b.label)));
      // The catch-all: any OpenAI-compatible or Ollama endpoint by URL + captured ref.
      available.push({
        id: "custom",
        label: "Custom (OpenAI-compatible or Ollama endpoint)",
        authKinds: ["api_key"],
        connectableByAgent: true,
        custom: true,
        newAccount: withTrialConnectFlags("custom", newAccountPreview("custom"), trialPreview),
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
  "providers.migrateFromEnv": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may migrate provider credentials."),
      );
      return;
    }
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
