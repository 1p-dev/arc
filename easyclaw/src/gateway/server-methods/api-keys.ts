import { resolveOpenClawAgentDir } from "../../agents/agent-paths.js";
import { hasAuthForProvider } from "../../agents/tools/model-config.helpers.js";
import { CURATED } from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  type ApiKeyScope,
} from "../api-keys-store.js";
import {
  PROTOCOL_PROXY_ENDPOINTS,
  endpointServesModel,
  type ProtocolProxyEndpoint,
  type ProtocolProxyId,
} from "../protocol-proxy-endpoints.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Scoped API-key control plane (api-keys-store.ts) plus read-only descriptors
// for the native protocol proxy endpoints (protocol-proxy-endpoints.ts). The
// /manage/endpoints UI drives these. `apikeys.create` returns the plaintext
// token EXACTLY ONCE -- only its hash persists -- so the UI must show it in a
// copy-now dialog. Records returned here are already redacted (no key_hash).
// Every mutation broadcasts `apikeys.changed` (dropIfSlow) so connected UIs
// refetch their key list.

/** Descriptor for one protocol proxy endpoint, as shown on /manage/endpoints. */
export type EndpointDescriptor = {
  id: ProtocolProxyId;
  label: string;
  basePath: string;
  completionsPath: string;
  modelsPath: string;
  scope: ApiKeyScope;
  enabled: boolean;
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
    if (
      typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now()
    ) {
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
 * Catalogue rows the endpoint can actually serve right now: protocol match,
 * dispatchable (api set) and a resolvable credential. Defensive by design -- a
 * catalogue or auth-store hiccup must degrade the count to 0, never break the
 * RPC.
 */
function countEndpointModels(endpoint: ProtocolProxyEndpoint): number {
  try {
    const agentDir = resolveOpenClawAgentDir();
    const authByProvider = new Map<string, boolean>();
    let count = 0;
    for (const group of Object.values(CURATED)) {
      for (const model of group) {
        if (!model.api || !endpointServesModel(endpoint, model)) {
          continue;
        }
        let hasAuth = authByProvider.get(model.provider);
        if (hasAuth === undefined) {
          hasAuth = hasAuthForProvider({ provider: model.provider, agentDir });
          authByProvider.set(model.provider, hasAuth);
        }
        if (hasAuth) {
          count += 1;
        }
      }
    }
    return count;
  } catch {
    return 0;
  }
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
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "id must be a non-empty string"),
      );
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
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `unknown or already-revoked API key: ${id}`),
      );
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
      const endpoints: EndpointDescriptor[] = PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => ({
        id: endpoint.id,
        label: endpoint.label,
        basePath: endpoint.basePath,
        completionsPath: endpoint.completionsPath,
        modelsPath: endpoint.modelsPath,
        scope: endpoint.scope,
        enabled,
        modelCount: countEndpointModels(endpoint),
      }));
      respond(true, { endpoints }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
