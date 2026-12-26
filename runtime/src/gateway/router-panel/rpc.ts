/**
 * Operator-only (`ADMIN_SCOPE` + `isOperatorCaller`) gateway RPCs for the
 * isolated CLIProxyAPI Management UI (A-1128-06 Step 4):
 * - `routers.panel.status`
 * - `routers.panel.setManagementKey`
 * - `routers.panel.clearManagementKey`
 * - `routers.panel.signin`
 * - `routers.panel.nameAccounts`: Arc names the router's unnamed accounts (A-1201-12); the operator's dialog on the
 *   router window is the confirm.
 * - `routers.panel.sync`: Operator-only forced discovery & management sync for one router (T-1203).
 * - `routers.panel.rotateClientKey`: Operator-only zero-401 in-place rotation for an Arc-minted router client key (T-1212).
 */

import type { RouterNamingResult } from "../../agents/auth-profiles/adapter-naming.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import { normalizeCliProxyBaseUrl } from "../../agents/providers/cliproxy-wire.js";
import {
  providerDiscoveryAuthFailure,
  syncRouterProviderDiscoveryNow,
} from "../../agents/providers/discovery-cache.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  readRouterSyncFailure,
  recordRouterSyncFailure,
  type RouterSyncFailure,
} from "../../agents/providers/router-sync-failure.js";
import { getProvider, upsertProvider, type ProviderRecord } from "../../agents/providers/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { routerMintedClientKeyExists } from "../../vault/provider-credentials.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { resolveRouterOrigin, ROUTER_PANEL_PATH_PREFIX } from "../router-origin.js";
import { isOperatorCaller } from "../server-methods/agent-config-writer.js";
import { readCliProxyClientKeyKind, type CliProxyClientKeyKind } from "../server-methods/providers-router-replace.js";
import type { GatewayClient, GatewayRequestHandlers } from "../server-methods/types.js";
import { readRouterAccounts, type RouterAccountsView } from "./accounts.js";
import { routerManagementWriteRoot } from "./client-key.js";
import {
  DEFAULT_PINNED_MANAGEMENT_CENTER_SHA256,
  hasRouterAutoNamingConsent,
  isCliProxyProviderRecord,
  isValidRouterInstanceId,
  normalizePinnedSha256,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
  routerManagementLinks,
  type RouterManagementLinks,
  withRouterPanelMeta,
} from "./config.js";
import { linkRouterManagementKey } from "./link.js";
import {
  rotateRouterMintedClientKeyInPlace,
  type RotateMintedClientKeyParams,
  type RotateMintedClientKeyResult,
} from "./rotate-client-key.js";
import { forgetRouterPanelSessions, mintRouterSigninCode } from "./signin.js";
import {
  type RouterManagementKeyCheck,
  type RouterManagementKeySummary,
  type RouterVaultValidationResult,
  validateRouterManagementKeyVaultItem,
} from "./vault-key.js";

const log = createSubsystemLogger("router-panel-rpc");

const OPERATOR_ONLY_MESSAGE =
  "Router management panel controls are operator-only on Admin -> Accounts & Pools and cannot be called by agents or tools.";

/**
 * Authoritative operator-admin check for router management panel RPCs and
 * security-sensitive edits to linked router providers. Blocks agents,
 * local-runtime capabilities, non-operator apps, backend `gateway-client`
 * connections, non-operator roles, and operator connections lacking `operator.admin`.
 */
export function isAuthoritativeRouterOperator(client: GatewayClient | null | undefined): boolean {
  if (!isOperatorCaller(client)) {
    return false;
  }
  const role = client?.connect?.role;
  if (role !== undefined && role !== "operator") {
    return false;
  }
  const scopes = client?.connect?.scopes;
  if (scopes !== undefined && !scopes.includes(ADMIN_SCOPE)) {
    return false;
  }
  return true;
}

export type RouterPanelUnavailableReason =
  | "not_found"
  | "not_router_provider"
  | "provider_disabled"
  | "missing_base_url"
  | "router_origin_not_configured"
  | "missing_management_key"
  | "management_key_invalid"
  | "vault_unavailable";

export interface RouterPanelStatusResponse {
  instanceId: string;
  supported: boolean;
  enabled: boolean;
  hasBaseUrl: boolean;
  routerOriginConfigured: boolean;
  routerOrigin?: string;
  managementKeyLinked: boolean;
  managementKeyItem?: RouterManagementKeySummary;
  pinnedSha256?: string;
  defaultPinnedSha256: readonly string[];
  ready: boolean;
  reason?: RouterPanelUnavailableReason;
  reasonDetail?: string;
  /** Links to the router's own Management Center and its priority list, from the stored address (B-6). */
  links?: RouterManagementLinks;
  /** The accounts behind the router by service, with 30-day turns and tokens, from core's cache (B-6). */
  accounts?: RouterAccountsView;
  /**
   * True only when a pre-existing router has a linked management key, unnamed accounts, and no saved or carried
   * automatic-naming consent (T-cd04bbac9d57, option a). Gates the one-time opt-in prompt on the router row.
   */
  needsAutoNamingConsent?: boolean;
  /**
   * Why the router's accounts are not listed (T-1209): no management key is linked, or the last account sync could not
   * read the management API with the linked one. Absent when a key is linked and its last read worked (or none ran yet).
   */
  syncFailure?: RouterSyncFailure;
  /** Non-secret kind of stored client key (`minted` | `pasted` | `inline`), never decrypting Vault material (T-1212). */
  clientKeyKind?: CliProxyClientKeyKind;
  /** True when the operator can trigger one-click minted client-key rotation (`routers.panel.rotateClientKey`). */
  canRotateMintedKey?: boolean;
}

export interface RouterPanelRpcDeps {
  resolveRouterOrigin?: () => string | undefined;
  getProvider?: (id: string) => ProviderRecord | undefined;
  upsertProvider?: typeof upsertProvider;
  validateVaultItem?: (itemId: string, check?: RouterManagementKeyCheck) => Promise<RouterVaultValidationResult>;
  readAccounts?: (provider: string) => RouterAccountsView | undefined;
  nameAccounts?: (provider: string, params: { by: string }) => Promise<RouterNamingResult>;
  syncRouter?: (provider: string) => Promise<{ read: "ok" | "failed" } | void>;
  readClientKeyKind?: (
    providerId: string,
    record: ProviderRecord | undefined,
  ) => Promise<CliProxyClientKeyKind | undefined>;
  mintedKeyExists?: (provider: string, label: string) => Promise<boolean>;
  rotateMintedClientKey?: (params: RotateMintedClientKeyParams) => Promise<RotateMintedClientKeyResult>;
  flushCachesAfterRotation?: () => Promise<void>;
  now?: () => number;
}

async function nameThroughRuntime(provider: string, params: { by: string }): Promise<RouterNamingResult> {
  const { nameAdapterAccounts } = await import("../../agents/auth-profiles/adapter-naming.js");
  return await nameAdapterAccounts(provider, { ...params, grantConsent: true });
}

async function syncRouterThroughRuntime(provider: string): Promise<{ read: "ok" | "failed" }> {
  return await syncRouterProviderDiscoveryNow(provider);
}

function readInstanceIdParam(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return null;
  }
  const raw = (params as Record<string, unknown>).instanceId;
  return isValidRouterInstanceId(raw) ? raw : null;
}

async function computeRouterPanelStatus(
  instanceId: string,
  deps: Required<
    Pick<
      RouterPanelRpcDeps,
      "resolveRouterOrigin" | "getProvider" | "validateVaultItem" | "readAccounts" | "readClientKeyKind"
    >
  >,
): Promise<RouterPanelStatusResponse> {
  const routerOrigin = deps.resolveRouterOrigin();
  const base: RouterPanelStatusResponse = {
    instanceId,
    supported: false,
    enabled: false,
    hasBaseUrl: false,
    routerOriginConfigured: Boolean(routerOrigin),
    ...(routerOrigin ? { routerOrigin } : {}),
    managementKeyLinked: false,
    defaultPinnedSha256: DEFAULT_PINNED_MANAGEMENT_CENTER_SHA256,
    ready: false,
  };

  const record = deps.getProvider(instanceId);
  if (!record) {
    return { ...base, reason: "not_found", reasonDetail: `Provider "${instanceId}" was not found.` };
  }
  if (!isCliProxyProviderRecord(record)) {
    return {
      ...base,
      enabled: record.enabled,
      reason: "not_router_provider",
      reasonDetail: `Provider "${instanceId}" is not a CLIProxyAPI router.`,
    };
  }

  const upstreamRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
  const meta = readRouterPanelMeta(record.meta);
  const status: RouterPanelStatusResponse = {
    ...base,
    supported: true,
    enabled: record.enabled,
    hasBaseUrl: Boolean(upstreamRoot),
    ...(meta?.pinnedSha256 ? { pinnedSha256: meta.pinnedSha256 } : {}),
  };
  const links = routerManagementLinks(record.baseUrl);
  if (links) {
    status.links = links;
  }
  const accounts = deps.readAccounts(instanceId);
  if (accounts) {
    status.accounts = accounts;
  }
  // Said before any early return below, so every card that reads the status can say why accounts or models are missing.
  const managementSyncFailure = meta?.managementKeyVaultItemId
    ? readRouterSyncFailure(instanceId, meta.managementKeyVaultItemId)
    : "no_key";
  const discoveryAuthFailure = providerDiscoveryAuthFailure(instanceId);
  const discoverySyncFailure: RouterSyncFailure | undefined =
    discoveryAuthFailure === "needs_key"
      ? "client_key_missing"
      : discoveryAuthFailure === "refused"
        ? "client_key_refused"
        : undefined;
  const syncFailure = managementSyncFailure ?? discoverySyncFailure;
  if (syncFailure) {
    status.syncFailure = syncFailure;
  }
  try {
    const keyKind = await deps.readClientKeyKind(instanceId, record);
    if (keyKind) {
      status.clientKeyKind = keyKind;
    }
  } catch {
    // Non-fatal in isolated tests without an auth-profile store.
  }

  if (meta?.managementKeyVaultItemId) {
    // Already linked: its provenance was checked when it was (an agent may have linked an owner-held item).
    const validated = await deps.validateVaultItem(meta.managementKeyVaultItemId, { mode: "linked" });
    if (validated.ok) {
      status.managementKeyLinked = true;
      status.managementKeyItem = validated.item;
    } else if (validated.code === "locked" || validated.code === "unavailable") {
      return {
        ...status,
        managementKeyLinked: true,
        reason: "vault_unavailable",
        reasonDetail: validated.message,
      };
    } else {
      return {
        ...status,
        reason: "management_key_invalid",
        reasonDetail: validated.message,
      };
    }
  }
  if (
    status.clientKeyKind === "minted" &&
    status.managementKeyLinked &&
    record.enabled &&
    upstreamRoot &&
    routerManagementWriteRoot(upstreamRoot)
  ) {
    status.canRotateMintedKey = true;
  }

  if (!record.enabled) {
    return {
      ...status,
      reason: "provider_disabled",
      reasonDetail: "Enable this provider before opening its router panel.",
    };
  }
  if (!upstreamRoot) {
    return {
      ...status,
      reason: "missing_base_url",
      reasonDetail: "This router provider has no valid HTTP(S) base URL.",
    };
  }
  const hasUnnamedAccounts = Boolean(
    accounts?.upstreams.some((upstream) => upstream.accounts.some((account) => account.nameState === "unnamed")),
  );
  if (status.managementKeyLinked && hasUnnamedAccounts && !hasRouterAutoNamingConsent(record)) {
    status.needsAutoNamingConsent = true;
  }
  if (!routerOrigin) {
    return {
      ...status,
      reason: "router_origin_not_configured",
      // Shown to the operator (/admin/routers/<id>) and agents: what they get, never setup steps or env names.
      reasonDetail: "The built-in panel is off here; Open management opens the router's own management page.",
    };
  }
  if (!status.managementKeyLinked) {
    return {
      ...status,
      reason: "missing_management_key",
      reasonDetail: "Link this router's management key from the Vault before opening its panel.",
    };
  }

  return { ...status, ready: true };
}

export function createRouterPanelRpcHandlers(deps: RouterPanelRpcDeps = {}): GatewayRequestHandlers {
  const resolvedDeps = {
    resolveRouterOrigin: deps.resolveRouterOrigin ?? (() => resolveRouterOrigin()),
    getProvider: deps.getProvider ?? getProvider,
    upsertProvider: deps.upsertProvider ?? upsertProvider,
    readAccounts: deps.readAccounts ?? ((provider: string) => readRouterAccounts(provider)),
    validateVaultItem:
      deps.validateVaultItem ??
      ((itemId: string, check?: RouterManagementKeyCheck) => validateRouterManagementKeyVaultItem(itemId, {}, check)),
    readClientKeyKind:
      deps.readClientKeyKind ??
      ((providerId: string, record: ProviderRecord | undefined) => readCliProxyClientKeyKind(providerId, record)),
    now: deps.now ?? (() => Date.now()),
  };

  return {
    "routers.panel.status": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid routers.panel.status params: valid instanceId required"),
        );
        return;
      }
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      respond(true, status, undefined);
    },

    "routers.panel.setManagementKey": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      const rawParams = params ?? {};
      const vaultItemId = typeof rawParams.vaultItemId === "string" ? rawParams.vaultItemId.trim() : "";
      if (!instanceId || !vaultItemId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "invalid routers.panel.setManagementKey params: instanceId and vaultItemId are required",
          ),
        );
        return;
      }
      let nextPinnedSha256: string | null | undefined = undefined;
      if (rawParams.pinnedSha256 !== undefined) {
        if (rawParams.pinnedSha256 === null || rawParams.pinnedSha256 === "") {
          nextPinnedSha256 = null;
        } else {
          const parsedSha = normalizePinnedSha256(rawParams.pinnedSha256);
          if (!parsedSha) {
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.INVALID_REQUEST,
                "pinnedSha256 must be a 64-character lowercase SHA-256 hex digest",
              ),
            );
            return;
          }
          nextPinnedSha256 = parsedSha;
        }
      }

      const record = resolvedDeps.getProvider(instanceId);
      if (!record) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider: ${instanceId}`));
        return;
      }
      if (!isCliProxyProviderRecord(record)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `provider "${instanceId}" is not a CLIProxyAPI router`),
        );
        return;
      }

      const validated = await resolvedDeps.validateVaultItem(vaultItemId, { mode: "operator-link" });
      if (!validated.ok) {
        const code =
          validated.code === "locked" || validated.code === "unavailable"
            ? ErrorCodes.UNAVAILABLE
            : ErrorCodes.INVALID_REQUEST;
        respond(false, undefined, errorShape(code, validated.message));
        return;
      }

      linkRouterManagementKey({
        record,
        vaultItemId: validated.item.id,
        pinnedSha256: nextPinnedSha256,
        upsertProvider: resolvedDeps.upsertProvider,
        by: "operator",
      });
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      respond(true, status, undefined);
    },

    "routers.panel.clearManagementKey": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "invalid routers.panel.clearManagementKey params: valid instanceId required",
          ),
        );
        return;
      }
      const record = resolvedDeps.getProvider(instanceId);
      if (!record) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider: ${instanceId}`));
        return;
      }
      if (!isCliProxyProviderRecord(record)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `provider "${instanceId}" is not a CLIProxyAPI router`),
        );
        return;
      }
      const existingMeta = readRouterPanelMeta(record.meta);
      const updatedMeta = withRouterPanelMeta(record.meta, {
        ...(existingMeta?.pinnedSha256 ? { pinnedSha256: existingMeta.pinnedSha256 } : {}),
        namingConsentRevoked: true,
      });
      resolvedDeps.upsertProvider(
        {
          id: record.id,
          type: record.type,
          baseUrl: record.baseUrl,
          api: record.api,
          enabled: record.enabled,
          discovery: record.discovery,
          meta: updatedMeta,
        },
        "operator",
      );
      forgetRouterPanelSessions(instanceId);
      emitCatalogChanged("routers.panel.clearManagementKey");
      log.info(`evt=router_panel_key_cleared instanceId=${instanceId}`);
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      respond(true, status, undefined);
    },

    "routers.panel.nameAccounts": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "invalid routers.panel.nameAccounts params: valid instanceId required",
          ),
        );
        return;
      }
      const record = resolvedDeps.getProvider(instanceId);
      if (!record || !isCliProxyProviderRecord(record)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `provider "${instanceId}" is not a CLIProxyAPI router`),
        );
        return;
      }
      const naming = await (deps.nameAccounts ?? nameThroughRuntime)(instanceId, { by: "operator" });
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      respond(true, { naming, status }, undefined);
    },

    "routers.panel.sync": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid routers.panel.sync params: valid instanceId required"),
        );
        return;
      }
      const record = resolvedDeps.getProvider(instanceId);
      if (!record || !isCliProxyProviderRecord(record)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `provider "${instanceId}" is not a CLIProxyAPI router`),
        );
        return;
      }
      if (!record.enabled) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Enable this provider before refreshing its router accounts."),
        );
        return;
      }
      if (!normalizeRouterUpstreamRootUrl(record.baseUrl)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "This router provider has no valid HTTP(S) base URL."),
        );
        return;
      }
      const syncResult = await (deps.syncRouter ?? syncRouterThroughRuntime)(instanceId);
      const read: "ok" | "failed" = syncResult?.read ?? "ok";
      const managementKeyItemId = readRouterPanelMeta(record.meta)?.managementKeyVaultItemId;
      if (
        read === "failed" &&
        managementKeyItemId &&
        !readRouterSyncFailure(instanceId, managementKeyItemId) &&
        !providerDiscoveryAuthFailure(instanceId)
      ) {
        recordRouterSyncFailure({ provider: instanceId, reason: "unreachable", managementKeyItemId });
      }
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      if (read === "failed" && !status.syncFailure) {
        status.syncFailure = "unreachable";
      }
      log.info(`evt=router_panel_synced instanceId=${instanceId} read=${read}`);
      respond(true, { ok: true, instanceId, read, status }, undefined);
    },

    "routers.panel.signin": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid routers.panel.signin params: valid instanceId required"),
        );
        return;
      }
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      const upstreamRoot = normalizeRouterUpstreamRootUrl(resolvedDeps.getProvider(instanceId)?.baseUrl);
      if (!status.ready || !status.routerOrigin || !status.managementKeyItem || !upstreamRoot) {
        const errorCode =
          status.reason === "router_origin_not_configured" ||
          status.reason === "management_key_invalid" ||
          status.reason === "vault_unavailable"
            ? ErrorCodes.UNAVAILABLE
            : ErrorCodes.INVALID_REQUEST;
        respond(
          false,
          undefined,
          errorShape(errorCode, status.reasonDetail ?? "Router management panel is not available.", {
            details: { reason: status.reason },
          }),
        );
        return;
      }

      const { code, expiresAt } = mintRouterSigninCode(
        {
          instanceId,
          managementKeyVaultItemId: status.managementKeyItem.id,
          upstreamRoot,
        },
        resolvedDeps.now(),
      );
      const url = `${status.routerOrigin}${ROUTER_PANEL_PATH_PREFIX}${instanceId}/signin?code=${encodeURIComponent(code)}`;
      log.info(`evt=router_panel_signin_minted instanceId=${instanceId}`);
      respond(true, { url, expiresAt, routerOrigin: status.routerOrigin }, undefined);
    },

    "routers.panel.rotateClientKey": async ({ params, respond, client }) => {
      if (!isAuthoritativeRouterOperator(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_MESSAGE));
        return;
      }
      const instanceId = readInstanceIdParam(params);
      if (!instanceId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "invalid routers.panel.rotateClientKey params: valid instanceId required",
          ),
        );
        return;
      }
      const record = resolvedDeps.getProvider(instanceId);
      if (!record || !isCliProxyProviderRecord(record)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `provider "${instanceId}" is not a CLIProxyAPI router`),
        );
        return;
      }
      if (!record.enabled) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Enable this provider before rotating its client key."),
        );
        return;
      }
      const routerRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
      const endpoint = normalizeCliProxyBaseUrl(record.baseUrl);
      if (!routerRoot || !endpoint || !routerManagementWriteRoot(routerRoot)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "This router address must be https:// (or http:// to this computer) to rotate its Arc-managed client key.",
          ),
        );
        return;
      }
      const managementKeyItemId = readRouterPanelMeta(record.meta)?.managementKeyVaultItemId;
      if (!managementKeyItemId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Link this router's management key before rotating its Arc-managed client key.",
          ),
        );
        return;
      }
      const validated = await resolvedDeps.validateVaultItem(managementKeyItemId, { mode: "linked" });
      if (!validated.ok) {
        const code =
          validated.code === "locked" || validated.code === "unavailable"
            ? ErrorCodes.UNAVAILABLE
            : ErrorCodes.INVALID_REQUEST;
        respond(false, undefined, errorShape(code, validated.message));
        return;
      }
      const hasMintedKey = await (deps.mintedKeyExists ?? routerMintedClientKeyExists)(instanceId, "default");
      if (!hasMintedKey) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "This router uses a pasted client key, not an Arc-managed key. Use Change key or save the new key on the same router address to rotate it in place.",
            { details: { code: "not_minted" } },
          ),
        );
        return;
      }
      const flushCaches =
        deps.flushCachesAfterRotation ??
        (async () => {
          clearRuntimeAuthProfileStoreSnapshots();
          flushModelProviderCaches();
          emitCatalogChanged("routers.panel.rotateClientKey");
        });
      const result = await (deps.rotateMintedClientKey ?? rotateRouterMintedClientKeyInPlace)({
        provider: instanceId,
        label: "default",
        endpoint,
        routerRoot,
        managementKeyItemId: validated.item.id,
        deps: { flushCaches },
      });
      if (!result.ok) {
        const code = result.code === "vault_unavailable" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST;
        respond(false, undefined, errorShape(code, result.message, { details: { code: result.code } }));
        return;
      }
      const status = await computeRouterPanelStatus(instanceId, resolvedDeps);
      log.info(`evt=router_panel_client_key_rotated instanceId=${instanceId} profileId=${result.profileId}`);
      respond(
        true,
        {
          ok: true,
          rotated: true,
          instanceId,
          profileId: result.profileId,
          oldKeyLine: result.oldKeyLine,
          status,
        },
        undefined,
      );
    },
  };
}
