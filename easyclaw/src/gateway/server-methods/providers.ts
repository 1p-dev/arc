import { probeProviderConnection } from "../../agents/providers/probe.js";
import { assertNoCredentialFields, ProviderWriteSchema } from "../../agents/providers/schema.js";
import {
  deleteProvider,
  getProvider,
  readProviders,
  setProviderEnabled,
  setProviderOrder,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersDeleteParams,
  validateProvidersGetParams,
  validateProvidersListParams,
  validateProvidersSetEnabledParams,
  validateProvidersSetOrderParams,
  validateProvidersSetParams,
  validateProvidersTestParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Providers store control plane. Provider CONNECTION lives in the gateway-owned
// SQLite store (no config writes, no restarts): the connection overlay merges it
// into `cfg.models.providers` at config resolution, so a store edit is picked up
// within the cache TTL. `providers.set` validates through the strict Zod
// write-boundary and rejects any credential field; `providers.test` is a pure,
// side-effect-free connectivity probe. The Settings -> Providers UI drives these.
//
// CREDENTIALS NEVER ENTER THE STORE. Validation rejects them on the way in; keys
// stay in auth-profiles / the credentials-file pattern.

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
  return { ok: true, value: parsed.data };
}

export const providersHandlers: GatewayRequestHandlers = {
  "providers.list": async ({ params, respond }) => {
    if (!validateProvidersListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.list params: ${formatValidationErrors(
            validateProvidersListParams.errors,
          )}`,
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
          `invalid providers.get params: ${formatValidationErrors(
            validateProvidersGetParams.errors,
          )}`,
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
          `invalid providers.set params: ${formatValidationErrors(
            validateProvidersSetParams.errors,
          )}`,
        ),
      );
      return;
    }
    const parsed = parseProviderPayload((params as { provider: unknown }).provider);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    try {
      upsertProvider({
        id: parsed.value.id,
        type: parsed.value.type,
        baseUrl: parsed.value.baseUrl,
        api: parsed.value.api,
        enabled: parsed.value.enabled ?? true,
        discovery: parsed.value.discovery ?? false,
        meta: parsed.value.meta,
        position: parsed.value.position,
      });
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
          `invalid providers.delete params: ${formatValidationErrors(
            validateProvidersDeleteParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { id } = params as { id: string };
    try {
      deleteProvider(id);
      respond(true, { ok: true }, undefined);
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
          `invalid providers.setEnabled params: ${formatValidationErrors(
            validateProvidersSetEnabledParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { id, enabled } = params as { id: string; enabled: boolean };
    try {
      setProviderEnabled(id, enabled);
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.setOrder": async ({ params, respond }) => {
    if (!validateProvidersSetOrderParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setOrder params: ${formatValidationErrors(
            validateProvidersSetOrderParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { ids } = params as { ids: string[] };
    try {
      setProviderOrder(ids);
      respond(true, { ok: true }, undefined);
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
          `invalid providers.test params: ${formatValidationErrors(
            validateProvidersTestParams.errors,
          )}`,
        ),
      );
      return;
    }
    const p = params as { id?: string; provider?: unknown };
    // Probe an unsaved connection (UI "Test" before save) or a stored one by id.
    let target: { type: string; api?: string; baseUrl?: string } | undefined;
    if (p.provider !== undefined) {
      const parsed = parseProviderPayload(p.provider);
      if (!parsed.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
        return;
      }
      target = { type: parsed.value.type, api: parsed.value.api, baseUrl: parsed.value.baseUrl };
    } else if (p.id) {
      const stored = getProvider(p.id);
      if (!stored) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider: ${p.id}`),
        );
        return;
      }
      target = { type: stored.type, api: stored.api, baseUrl: stored.baseUrl };
    } else {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.test needs an id or a provider"),
      );
      return;
    }
    try {
      respond(true, { result: await probeProviderConnection(target) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
