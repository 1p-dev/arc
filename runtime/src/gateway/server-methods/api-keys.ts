import { type ApiKeyScope, isMcpScope } from "../../canon/api-key-scopes.js";
import { loadConfig } from "../../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { ensureChannelContact, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { endAllSeatKeys, endSeatKey } from "../../seat-keys/end.js";
import { isHarnessSessionSeat } from "../../seat-keys/harness-session-seat.js";
import { listSeatKeyRows, readSeatKeyRow } from "../../seat-keys/store.js";
import {
  applySeatKeySwitch,
  SEAT_KEY_SWITCH_AGENT_WRITE_REFUSAL,
  SEAT_KEY_SWITCH_PATH,
  seatKeysAllowed,
} from "../../seat-keys/switch.js";
import { seatKeyListed, seatKeyView } from "../../seat-keys/view.js";
import {
  createApiKey,
  describeApiKeyScopeProblem,
  listApiKeys,
  MCP_KEY_CONTACT_CHANNEL,
  mintApiKeyId,
  reissueApiKey,
  resolveLiveApiKeyById,
  revokeApiKey,
  setApiKeyStorePreview,
} from "../api-keys-store.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { PROTOCOL_PROXY_ENDPOINTS, type ProtocolProxyId, type ProtocolProxyWire } from "../protocol-proxy-endpoints.js";
import { listProtocolProxyModels } from "../protocol-proxy-inference.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isAgentConfigWriter } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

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
// A third kind is made by agents, never here: a seat key (`seat-keys/`), for
// a coding harness on another machine. The list carries each one's seat and
// the operator's switch that allows them; `apikeys.setSeatKeys` is that
// switch; revoking one here ends it and removes its vault item; and a seat
// key is never reissued, since its secret lives only in the agent's vault item.

const log = createSubsystemLogger("api-keys");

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

// What the page may issue: a model key, or a harness key made of MCP scopes.
// The other service scopes (`history.read`, `phone-line`) are minted by the
// runtime for its own services and never from here. The set rules (one
// surface per key, `mcp.owner` needs `mcp.chat`) are the store's.
function isOperatorIssuableScope(scope: unknown): scope is ApiKeyScope {
  return scope === "completions" || isMcpScope(scope);
}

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
    if (scopeList.length === 0 || !scopeList.every(isOperatorIssuableScope)) {
      return {
        ok: false,
        message: 'scopes must be ["completions"] or a non-empty set of mcp.* scopes',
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
      // the operator made and the ones agents had made for seats on machines (`seat-keys/harness-session-seat.ts`).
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
      respond(true, { keys, seatKeys: { enabled: seatKeysAllowed(loadConfig()) } }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "apikeys.setSeatKeys": async ({ params, respond, context, client }) => {
    // The operator's switch that lets agents make seat keys. Off ends every
    // seat key at once, as well as stopping new ones; the gate refuses them
    // all while it is off whichever way it was turned off.
    const enabled = params.enabled;
    if (typeof enabled !== "boolean" || Object.keys(params).some((key) => key !== "enabled")) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "enabled (boolean) is the only parameter"));
      return;
    }
    if (isAgentConfigWriter(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `apikeys.setSeatKeys refused: ${SEAT_KEY_SWITCH_AGENT_WRITE_REFUSAL} (${SEAT_KEY_SWITCH_PATH}).`,
        ),
      );
      return;
    }
    let ended = 0;
    try {
      await mutateConfigFile((config) => (applySeatKeySwitch(config as PlayerOneConfig, enabled) ? true : SKIP_WRITE), {
        label: "apikeys.setSeatKeys",
      });
      if (!enabled) {
        ended = await endAllSeatKeys("switch-off");
      }
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      return;
    }
    log.info(
      `evt=seat-keys-switch enabled=${enabled} ended=${ended} ${formatControlPlaneActor(resolveControlPlaneActor(client))}`,
    );
    context.broadcast("apikeys.changed", {}, { dropIfSlow: true });
    respond(true, { enabled, ended }, undefined);
  },

  "apikeys.create": async ({ params, respond, context }) => {
    const parsed = parseCreateParams(params);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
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

  "apikeys.reissue": async ({ params, respond, context }) => {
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
            `API key ${id} is a seat key an agent had made; its secret is kept only in that agent's vault item, so it is not reissued. Revoke it, and the agent can have a new one made.`,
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
