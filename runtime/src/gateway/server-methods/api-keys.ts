import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool } from "../../agents/routing/pools-store.js";
import { type ApiKeyScope, hasOwnerApiKeyScope, isMcpScope } from "../../canon/api-key-scopes.js";
import { loadConfig } from "../../config/config.js";
import { ensureChannelContact, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import { endSeatKey } from "../../seat-keys/end.js";
import { isHarnessSessionSeat } from "../../seat-keys/harness-session-seat.js";
import { listSeatKeyRows, readSeatKeyRow } from "../../seat-keys/store.js";
import { seatKeyListed, seatKeyView } from "../../seat-keys/view.js";
import {
  createApiKey,
  describeApiKeyScopeProblem,
  listApiKeys,
  MCP_KEY_CONTACT_CHANNEL,
  mintApiKeyId,
  normalizeApiKeyAllowedModelsInput,
  normalizeApiKeyPoolIdInput,
  reissueApiKey,
  resolveLiveApiKeyById,
  revokeApiKey,
  setApiKeyOwner,
  setApiKeyStorePreview,
  updateApiKeyBinding,
} from "../api-keys-store.js";
import { PROTOCOL_PROXY_ENDPOINTS, type ProtocolProxyId, type ProtocolProxyWire } from "../protocol-proxy-endpoints.js";
import { listProtocolProxyModels } from "../protocol-proxy-inference.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

// Scoped API-key control plane (api-keys-store.ts) plus the read-only descriptor
// for the generic completion endpoint (protocol-proxy-endpoints.ts). The
// /admin/api-keys UI drives these. `apikeys.create` returns the plaintext
// token EXACTLY ONCE -- only its hash persists -- so the UI must show it in a
// copy-now dialog. Records returned here are already redacted (no key_hash).
// `apikeys.reissue` does the same for a key that already exists, whose secret
// the operator no longer has: a new secret, the same key. Every mutation
// broadcasts `apikeys.changed` (dropIfSlow) so connected UIs refetch their key
// list.
//
// Two kinds of key are made here: a model key (`completions`, the default)
// and a coding harness's key (a non-empty set of `mcp.*` scopes), which is
// also a contact on channel `mcp` so what the harness says is attributed to it
// (private-repo/1p/plans/easy-mcp/PLAN.md, "Keys and contacts").
//
// A third kind is never made here: a seat key (`seat-keys/`). The gateway
// makes one for each coding harness session it routes through the endpoint,
// which is not listed. Agents once had them made for seats on machines; the
// list still carries those an older build made, each with its seat and why it
// ended (all are ended: the route is gone), for a day after. Revoking one here
// ends it, and a seat key is never reissued.

/** Descriptor for one protocol proxy endpoint, as shown on /manage/endpoints. */
export type EndpointDescriptor = {
  id: ProtocolProxyId;
  label: string;
  /** The protocol a caller speaks: decides the quickstart the UI shows. */
  wire: ProtocolProxyWire;
  /** Whether model families other than this wire's own are accepted. */
  translate: boolean;
  basePath: string;
  completionsPath?: string;
  responsesPath?: string;
  messagesPath?: string;
  countTokensPath?: string;
  modelsPath: string;
  scope: ApiKeyScope;
  enabled: boolean;
  /** Rows THIS endpoint can serve, which differs across the endpoints. */
  modelCount: number;
};

// What the page may issue: a model key (`completions`, with optional
// `completions.owner`), or a harness key made of MCP scopes. The other service
// scopes (`history.read`, `phone-line`) are minted by the runtime for its own
// services and never from here. The set rules (one surface per key, `mcp.owner`
// needs `mcp.chat`, `completions.owner` needs `completions`) are the store's.
function isOperatorIssuableScope(scope: unknown): scope is ApiKeyScope {
  return scope === "completions" || scope === "completions.owner" || isMcpScope(scope);
}

const OWNER_SWITCH_OPERATOR_ONLY = "the owner switch can only be set by the operator from API keys";
const KEY_BINDING_OPERATOR_ONLY = "pool and model restrictions can only be set by the operator from API keys";

/**
 * Only the operator's own connection (`isOperatorCaller`, never a loopback
 * `gateway-client` agent tool, `localRuntimeCapability`, non-operator app or
 * API-key caller) may turn on or change an API key's owner switch or payer
 * pool/model bindings.
 */
function isOperatorOwnerSwitchCaller(client: GatewayClient | null | undefined): boolean {
  return !client?.internal?.apiKeyCaller && isOperatorCaller(client);
}

function poolExistsForApiKeyBinding(poolId: string): boolean {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return true;
  }
  return Boolean(readAccountPool(poolId));
}

const CREATE_PARAM_FIELDS = new Set(["name", "scopes", "expiresAt", "poolId", "allowedModels"]);
const SET_OWNER_PARAM_FIELDS = new Set(["id", "owner"]);
const UPDATE_PARAM_FIELDS = new Set(["id", "poolId", "allowedModels"]);

type CreateApiKeyParams = {
  name: string;
  scopes?: ApiKeyScope[];
  expiresAt?: number | null;
  poolId?: string | null;
  allowedModels?: string[] | null;
};

function parseCreateParams(
  params: Record<string, unknown>,
): { ok: true; value: CreateApiKeyParams } | { ok: false; message: string } {
  const unexpectedField = Object.keys(params).find((key) => !CREATE_PARAM_FIELDS.has(key));
  if (unexpectedField) {
    return {
      ok: false,
      message: `invalid apikeys.create params: unexpected field ${unexpectedField}`,
    };
  }
  const { name, scopes, expiresAt, poolId, allowedModels } = params;
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, message: "name must be a non-empty string" };
  }
  let parsedScopes: ApiKeyScope[] | undefined;
  if (scopes !== undefined) {
    if (!Array.isArray(scopes)) {
      return { ok: false, message: "scopes must be an array of scope names" };
    }
    const scopeList: unknown[] = scopes;
    if (scopeList.length === 0 || !scopeList.every(isOperatorIssuableScope)) {
      return {
        ok: false,
        message:
          'scopes must be ["completions"] (with optional "completions.owner") or a non-empty set of mcp.* scopes',
      };
    }
    const problem = describeApiKeyScopeProblem(scopeList);
    if (problem) {
      return { ok: false, message: problem };
    }
    parsedScopes = [...new Set(scopeList)];
  }
  let parsedExpiresAt: number | null | undefined;
  if (expiresAt === null) {
    parsedExpiresAt = null;
  } else if (expiresAt !== undefined) {
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      return { ok: false, message: "expiresAt must be a future ms epoch or null" };
    }
    parsedExpiresAt = expiresAt;
  }
  let parsedPoolId: string | null | undefined;
  if ("poolId" in params && poolId !== undefined) {
    try {
      parsedPoolId = normalizeApiKeyPoolIdInput(poolId);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  let parsedAllowedModels: string[] | null | undefined;
  if ("allowedModels" in params && allowedModels !== undefined) {
    try {
      parsedAllowedModels = normalizeApiKeyAllowedModelsInput(allowedModels);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  if (
    ((parsedPoolId !== undefined && parsedPoolId !== null) ||
      (parsedAllowedModels !== undefined && parsedAllowedModels !== null)) &&
    parsedScopes?.some(isMcpScope)
  ) {
    return { ok: false, message: "poolId and allowedModels are only for plain completions keys" };
  }
  return {
    ok: true,
    value: {
      name: name.trim(),
      ...(parsedScopes !== undefined ? { scopes: parsedScopes } : {}),
      ...(parsedExpiresAt !== undefined ? { expiresAt: parsedExpiresAt } : {}),
      ...(parsedPoolId !== undefined ? { poolId: parsedPoolId } : {}),
      ...(parsedAllowedModels !== undefined ? { allowedModels: parsedAllowedModels } : {}),
    },
  };
}

/**
 * The endpoints Admin > LLM Endpoints lists: those any key with the scope may call. One that names its callers (the
 * Gemini surface, which serves Arc's own Gemini CLI sessions) is not an endpoint for an external app.
 */
const LISTED_ENDPOINTS = PROTOCOL_PROXY_ENDPOINTS.filter((endpoint) => endpoint.callers === undefined);

/**
 * Runtime-catalogue rows each endpoint can serve right now.
 *
 * One catalogue read for all of them, because the work is the credential
 * discovery and not the filtering: an endpoint that translates serves every
 * eligible row, and a strict one serves only its own wire's models, so a
 * single count would be wrong for two of the three. Defensive by design: a
 * catalogue or auth-store hiccup degrades every count to 0.
 */
async function countEndpointModels(): Promise<Map<ProtocolProxyId, number>> {
  const counts = new Map<ProtocolProxyId, number>(LISTED_ENDPOINTS.map((endpoint) => [endpoint.id, 0]));
  try {
    // The API keys page lists what the endpoint serves, the operator's own screen: for no turn (T-1207).
    const models = await listProtocolProxyModels(loadConfig());
    for (const endpoint of LISTED_ENDPOINTS) {
      counts.set(
        endpoint.id,
        endpoint.translate ? models.length : models.filter((entry) => entry.model.api === "anthropic-messages").length,
      );
    }
  } catch {
    // Left at zero.
  }
  return counts;
}

/**
 * A coding harness's key, and the contact it speaks as.
 *
 * The id is minted first because the contact is addressed by it: channel
 * `mcp`, address the key id, the key's name, an agent the operator verified by
 * making the key. The row is inserted last with the contact's id, so a key
 * never exists without its contact; a failed insert leaves at most an unused
 * contact. Revoking the key later leaves the contact, so history stays
 * attributed.
 */
async function createHarnessApiKey(params: CreateApiKeyParams): Promise<ReturnType<typeof createApiKey>> {
  const id = mintApiKeyId();
  const contact = await ensureChannelContact({
    channel: MCP_KEY_CONTACT_CHANNEL,
    address: id,
    create: { displayName: params.name, kind: "external", isAgent: true },
    verified: true,
    verifiedBy: OPERATOR_VERIFIER,
  });
  return createApiKey({ ...params, id, contactId: contact.contactId });
}

export const apiKeysHandlers: GatewayRequestHandlers = {
  "apikeys.list": async ({ respond }) => {
    try {
      const seats = new Map(listSeatKeyRows().map((seat) => [seat.keyId, seat]));
      const now = Date.now();
      // A seat key long ended leaves the page; its rows keep the call log's names. A harness session's own key is the
      // gateway's, made and ended with the session like its MCP credential, and is not listed: the page lists the keys
      // the operator made and, for a day after each ended, the machine seat keys an older build made (`seat-keys/view.ts`).
      const keys = listApiKeys().flatMap((key) => {
        const seat = seats.get(key.id);
        if (!seat) {
          return [key];
        }
        if (isHarnessSessionSeat(seat)) {
          return [];
        }
        return seatKeyListed(seat, key, now) ? [{ ...key, seat: seatKeyView(seat) }] : [];
      });
      respond(true, { keys }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "apikeys.create": async ({ params, respond, context, client }) => {
    const parsed = parseCreateParams(params);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    if (parsed.value.scopes && hasOwnerApiKeyScope(parsed.value.scopes) && !isOperatorOwnerSwitchCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OWNER_SWITCH_OPERATOR_ONLY));
      return;
    }
    const setsKeyBinding =
      (parsed.value.poolId !== undefined && parsed.value.poolId !== null) ||
      (parsed.value.allowedModels !== undefined && parsed.value.allowedModels !== null);
    if (setsKeyBinding && !isOperatorOwnerSwitchCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, KEY_BINDING_OPERATOR_ONLY));
      return;
    }
    if (parsed.value.poolId) {
      let exists: boolean;
      try {
        exists = poolExistsForApiKeyBinding(parsed.value.poolId);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
        return;
      }
      if (!exists) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${parsed.value.poolId}" does not exist.`),
        );
        return;
      }
    }
    try {
      const { record, token } = parsed.value.scopes?.some(isMcpScope)
        ? await createHarnessApiKey(parsed.value)
        : createApiKey(parsed.value);
      context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
      respond(true, { record, token, ...(record.contactId ? { contactId: record.contactId } : {}) }, undefined);
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  "apikeys.revoke": async ({ params, respond, context }) => {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (!id) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string"));
      return;
    }
    let revoked: boolean;
    try {
      revoked = revokeApiKey(id);
      // A seat key ends with it: its seat row records why, and its vault item goes.
      if (revoked && readSeatKeyRow(id)) {
        await endSeatKey(id, "revoked");
      }
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    if (!revoked) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown or already-revoked API key: ${id}`));
      return;
    }
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { ok: true }, undefined);
  },

  "apikeys.reissue": async ({ params, respond, context, client }) => {
    // A new secret for a live key the operator issued, returned once: the key
    // keeps its id, name, scopes, contact and history, and the old secret stops
    // working at once. A service key the runtime minted for itself
    // (`history.read`, `phone-line`) is not the page's to reissue, for the same
    // reason it is not the page's to create.
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (!id) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string"));
      return;
    }
    let reissued: ReturnType<typeof reissueApiKey>;
    try {
      if (readSeatKeyRow(id)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `API key ${id} is a seat key: the gateway makes one for a harness session, and its secret is held nowhere it could be reissued from. It is not reissued; revoke it instead.`,
          ),
        );
        return;
      }
      const current = resolveLiveApiKeyById(id);
      if (current && !current.scopes.every(isOperatorIssuableScope)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `API key ${id} belongs to a Player One service and cannot be reissued`,
          ),
        );
        return;
      }
      if (current && hasOwnerApiKeyScope(current.scopes) && !isOperatorOwnerSwitchCaller(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OWNER_SWITCH_OPERATOR_ONLY));
        return;
      }
      reissued = current ? reissueApiKey(id) : null;
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    if (!reissued) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown, revoked or expired API key: ${id}`));
      return;
    }
    const { record, token } = reissued;
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { record, token, ...(record.contactId ? { contactId: record.contactId } : {}) }, undefined);
  },

  "apikeys.setOwner": async ({ params, respond, context, client }) => {
    // Only the operator may turn the owner switch on or off for a live plain
    // model key (`completions`, T-1208). Never reachable from an agent tool,
    // loopback gateway-client, or an API key caller.
    if (!isOperatorOwnerSwitchCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OWNER_SWITCH_OPERATOR_ONLY));
      return;
    }
    const unexpectedField = Object.keys(params).find((key) => !SET_OWNER_PARAM_FIELDS.has(key));
    if (unexpectedField) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid apikeys.setOwner params: unexpected field ${unexpectedField}`),
      );
      return;
    }
    const id = typeof params.id === "string" ? params.id.trim() : "";
    const owner = params.owner;
    if (!id || typeof owner !== "boolean") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string and owner must be a boolean"),
      );
      return;
    }
    let updated: ReturnType<typeof setApiKeyOwner>;
    try {
      updated = setApiKeyOwner(id, owner);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    if (!updated.ok) {
      const message =
        updated.reason === "seat_key"
          ? `API key ${id} is a seat key and cannot carry the owner switch`
          : updated.reason === "not_completions_key"
            ? `API key ${id} is not a completions key and cannot use the completions owner switch`
            : `unknown, revoked or expired API key: ${id}`;
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
      return;
    }
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { record: updated.record }, undefined);
  },

  "apikeys.update": async ({ params, respond, context, client }) => {
    // Only the operator may set or change a model key's account pool binding
    // or model allowlist. Never reachable from an agent tool, loopback
    // gateway-client, non-operator app, or an API key caller.
    if (!isOperatorOwnerSwitchCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, KEY_BINDING_OPERATOR_ONLY));
      return;
    }
    const unexpectedField = Object.keys(params).find((key) => !UPDATE_PARAM_FIELDS.has(key));
    if (unexpectedField) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid apikeys.update params: unexpected field ${unexpectedField}`),
      );
      return;
    }
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (!id) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string"));
      return;
    }
    const hasPoolId = "poolId" in params && params.poolId !== undefined;
    const hasAllowedModels = "allowedModels" in params && params.allowedModels !== undefined;
    if (!hasPoolId && !hasAllowedModels) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "apikeys.update requires poolId or allowedModels"),
      );
      return;
    }
    let parsedPoolId: string | null | undefined;
    if (hasPoolId) {
      try {
        parsedPoolId = normalizeApiKeyPoolIdInput(params.poolId);
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
        );
        return;
      }
    }
    let parsedAllowedModels: string[] | null | undefined;
    if (hasAllowedModels) {
      try {
        parsedAllowedModels = normalizeApiKeyAllowedModelsInput(params.allowedModels);
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
        );
        return;
      }
    }
    if (parsedPoolId) {
      let exists: boolean;
      try {
        exists = poolExistsForApiKeyBinding(parsedPoolId);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
        return;
      }
      if (!exists) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${parsedPoolId}" does not exist.`),
        );
        return;
      }
    }
    let updated: ReturnType<typeof updateApiKeyBinding>;
    try {
      updated = updateApiKeyBinding(id, {
        ...(hasPoolId ? { poolId: parsedPoolId } : {}),
        ...(hasAllowedModels ? { allowedModels: parsedAllowedModels } : {}),
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    if (!updated.ok) {
      const message =
        updated.reason === "seat_key"
          ? `API key ${id} is a seat key and cannot carry pool or model bindings`
          : updated.reason === "not_completions_key"
            ? `API key ${id} is not a completions key and cannot carry pool or model bindings`
            : `unknown, revoked or expired API key: ${id}`;
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
      return;
    }
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { record: updated.record }, undefined);
  },

  "apikeys.setPreview": async ({ params, respond, context }) => {
    // Whether the usage log keeps a readable excerpt of what this key sent.
    // Counts, cost and the prompt hash are unaffected either way.
    const id = typeof params.id === "string" ? params.id.trim() : "";
    const storePreview = params.storePreview;
    if (!id || typeof storePreview !== "boolean") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string and storePreview must be a boolean"),
      );
      return;
    }
    let updated: boolean;
    try {
      updated = setApiKeyStorePreview(id, storePreview);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    if (!updated) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown API key: ${id}`));
      return;
    }
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { ok: true }, undefined);
  },

  "endpoints.list": async ({ respond }) => {
    try {
      // One config toggle gates the whole proxy surface; default ON (scoped-key
      // auth is mandatory on every route anyway).
      const enabled = loadConfig().gateway?.http?.endpoints?.proxy?.enabled !== false;
      const modelCounts = await countEndpointModels();
      const endpoints: EndpointDescriptor[] = LISTED_ENDPOINTS.map((endpoint) => ({
        id: endpoint.id,
        label: endpoint.label,
        wire: endpoint.wire,
        translate: endpoint.translate,
        basePath: endpoint.basePath,
        ...(endpoint.completionsPath ? { completionsPath: endpoint.completionsPath } : {}),
        ...(endpoint.responsesPath ? { responsesPath: endpoint.responsesPath } : {}),
        ...(endpoint.messagesPath ? { messagesPath: endpoint.messagesPath } : {}),
        ...(endpoint.countTokensPath ? { countTokensPath: endpoint.countTokensPath } : {}),
        modelsPath: endpoint.modelsPath,
        scope: endpoint.scope,
        enabled,
        modelCount: modelCounts.get(endpoint.id) ?? 0,
      }));
      respond(true, { endpoints }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
