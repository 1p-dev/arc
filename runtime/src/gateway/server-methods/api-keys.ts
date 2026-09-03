import { loadConfig } from "../../config/config.js";
import { createApiKey, listApiKeys, revokeApiKey, setApiKeyStorePreview, type ApiKeyScope } from "../api-keys-store.js";
import { PROTOCOL_PROXY_ENDPOINTS, type ProtocolProxyId, type ProtocolProxyWire } from "../protocol-proxy-endpoints.js";
import { listProtocolProxyModels } from "../protocol-proxy-inference.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Scoped API-key control plane (api-keys-store.ts) plus the read-only descriptor
// for the generic completion endpoint (protocol-proxy-endpoints.ts). The
// /manage/endpoints UI drives these. `apikeys.create` returns the plaintext
// token EXACTLY ONCE -- only its hash persists -- so the UI must show it in a
// copy-now dialog. Records returned here are already redacted (no key_hash).
// Every mutation broadcasts `apikeys.changed` (dropIfSlow) so connected UIs
// refetch their key list.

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

// The RPC layer validates against the same scope vocabulary the store enforces
// (KNOWN_SCOPES in api-keys-store.ts); the store remains the backstop.
const KNOWN_API_KEY_SCOPES: readonly ApiKeyScope[] = ["completions"];

const CREATE_PARAM_FIELDS = new Set(["name", "scopes", "expiresAt"]);

type CreateApiKeyParams = {
  name: string;
  scopes?: ApiKeyScope[];
  expiresAt?: number | null;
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
  const { name, scopes, expiresAt } = params;
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, message: "name must be a non-empty string" };
  }
  let parsedScopes: ApiKeyScope[] | undefined;
  if (scopes !== undefined) {
    if (!Array.isArray(scopes)) {
      return { ok: false, message: "scopes must be an array of scope names" };
    }
    const scopeList: unknown[] = scopes;
    const invalidScope = scopeList.find(
      (scope) => typeof scope !== "string" || !KNOWN_API_KEY_SCOPES.includes(scope as ApiKeyScope),
    );
    if (scopeList.length === 0 || invalidScope !== undefined) {
      return {
        ok: false,
        message: `scopes must be a non-empty subset of: ${KNOWN_API_KEY_SCOPES.join(", ")}`,
      };
    }
    parsedScopes = scopeList as ApiKeyScope[];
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
  return {
    ok: true,
    value: {
      name: name.trim(),
      ...(parsedScopes !== undefined ? { scopes: parsedScopes } : {}),
      ...(parsedExpiresAt !== undefined ? { expiresAt: parsedExpiresAt } : {}),
    },
  };
}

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
  const counts = new Map<ProtocolProxyId, number>(PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => [endpoint.id, 0]));
  try {
    const models = await listProtocolProxyModels(loadConfig());
    for (const endpoint of PROTOCOL_PROXY_ENDPOINTS) {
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

export const apiKeysHandlers: GatewayRequestHandlers = {
  "apikeys.list": async ({ respond }) => {
    respond(true, { keys: listApiKeys() }, undefined);
  },

  "apikeys.create": async ({ params, respond, context }) => {
    const parsed = parseCreateParams(params);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    try {
      const { record, token } = createApiKey(parsed.value);
      context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
      respond(true, { record, token }, undefined);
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
      const endpoints: EndpointDescriptor[] = PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => ({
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
