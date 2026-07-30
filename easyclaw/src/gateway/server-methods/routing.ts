import {
  diagnoseRoutingTable,
  hasRoutingDiagnosticErrors,
} from "../../agents/routing/diagnostics.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import {
  ROUTING_PREDICATE_PROVIDERS,
  type RoutingContext,
} from "../../agents/routing/providers.js";
import { MODEL_ROLES } from "../../agents/routing/roles.js";
import {
  primeRouterCatalog,
  resolveProviderFlagships,
  resolveRoute,
} from "../../agents/routing/router.js";
import {
  activateRoute,
  deactivateRoute,
  deleteSessionRoutingRows,
  getSessionRoute,
  readRoutingTable,
  readUnavailableModels,
  setModelIgnored,
  setSessionRoute,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { loadConfig } from "../../config/config.js";
import {
  ModelRoutingSchema,
  SessionRoutingOverrideSchema,
} from "../../config/zod-schema.model-routing.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingActivateParams,
  validateRoutingDeactivateParams,
  validateRoutingFlagshipsParams,
  validateRoutingGetParams,
  validateRoutingModelSetIgnoredParams,
  validateRoutingProvidersParams,
  validateRoutingSessionGetParams,
  validateRoutingSessionSetParams,
  validateRoutingSetParams,
  validateRoutingTestParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Model Router control plane. Routing data lives in the gateway-owned SQLite
// store (no config writes, no restarts): `routing.set` replaces the whole
// table after Zod validation, `routing.test` is a pure simulation, the
// session/activation methods back per-chat routes and scoped (voice)
// overrides. The UI Routing tab, the plugin `routing` tool, and the voice
// lifecycle all drive these.

function sanitizeContext(raw: Record<string, unknown> | undefined): RoutingContext {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return {
    agentId: str(raw?.agentId),
    sessionId: str(raw?.sessionId),
    surface: str(raw?.surface),
    voiceMode: typeof raw?.voiceMode === "boolean" ? raw.voiceMode : undefined,
    taskKind: str(raw?.taskKind),
    jobId: str(raw?.jobId),
    flowId: str(raw?.flowId),
    messageChannel: str(raw?.messageChannel),
    scope: str(raw?.scope),
  };
}

export const routingHandlers: GatewayRequestHandlers = {
  "routing.get": async ({ params, respond }) => {
    if (!validateRoutingGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.get params: ${formatValidationErrors(validateRoutingGetParams.errors)}`,
        ),
      );
      return;
    }
    // `unavailable` lets control-plane surfaces mark chain entries the
    // compiler will skip (flagged not_in_catalog / model_not_found) instead
    // of letting a chain shrink silently. Additive: routing.* registers
    // params-only schemas, so older clients simply ignore the field.
    const table = readRoutingTable();
    respond(
      true,
      {
        table,
        unavailable: readUnavailableModels(),
        diagnostics: diagnoseRoutingTable(table),
      },
      undefined,
    );
  },

  "routing.set": async ({ params, respond }) => {
    if (!validateRoutingSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.set params: ${formatValidationErrors(validateRoutingSetParams.errors)}`,
        ),
      );
      return;
    }
    const parsed = ModelRoutingSchema.safeParse((params as { table: unknown }).table);
    if (!parsed.success) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid routing table: ${parsed.error.message}`),
      );
      return;
    }
    const diagnostics = diagnoseRoutingTable(parsed.data);
    if (hasRoutingDiagnosticErrors(diagnostics)) {
      respond(
        false,
        { ok: false, diagnostics },
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "routing table has semantic errors; fix the reported conditions before saving",
          { details: { diagnostics } },
        ),
      );
      return;
    }
    try {
      // Preserve the migration stamp; the table replace is otherwise total.
      const existing = readRoutingTable();
      writeRoutingTable({ ...parsed.data, migratedFrom: existing.migratedFrom });
      // Tell live UI surfaces (composer default label, catch-all summary
      // cards) to re-resolve -- a provider re-order changes the implicit
      // default without any config.changed signal.
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, diagnostics }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.model.setIgnored": async ({ params, respond }) => {
    if (!validateRoutingModelSetIgnoredParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.model.setIgnored params: ${formatValidationErrors(
            validateRoutingModelSetIgnoredParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { modelKey: rawModelKey, ignored } = params as {
      modelKey: string;
      ignored: boolean;
    };
    const slash = rawModelKey.indexOf("/");
    const provider = rawModelKey.slice(0, slash).trim();
    const model = rawModelKey.slice(slash + 1).trim();
    if (slash <= 0 || !provider || !model) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "modelKey must be a full provider/model reference"),
      );
      return;
    }
    const canonicalModelKey = `${provider}/${model}`;
    try {
      const changed = setModelIgnored(canonicalModelKey, ignored);
      if (changed) {
        emitRouteEvent({ type: "route.table_updated" });
      }
      respond(true, { ok: true, changed, modelKey: canonicalModelKey, ignored }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.test": async ({ params, respond }) => {
    if (!validateRoutingTestParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.test params: ${formatValidationErrors(validateRoutingTestParams.errors)}`,
        ),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      // Make sure availability/capability data is primed so simulations match
      // live resolution (no-op when already primed).
      await primeRouterCatalog(cfg);
      const route = resolveRoute({
        cfg,
        context: sanitizeContext((params as { context?: Record<string, unknown> }).context),
      });
      respond(true, { route }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.providers": async ({ params, respond }) => {
    if (!validateRoutingProvidersParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.providers params: ${formatValidationErrors(
            validateRoutingProvidersParams.errors,
          )}`,
        ),
      );
      return;
    }
    const providers = Object.entries(ROUTING_PREDICATE_PROVIDERS).map(([id, provider]) => ({
      id,
      label: provider.label,
      description: provider.description,
      options: provider.options,
      values: provider.finiteValues,
    }));
    respond(true, { providers, roles: MODEL_ROLES }, undefined);
  },

  "routing.flagships": async ({ params, respond }) => {
    if (!validateRoutingFlagshipsParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.flagships params: ${formatValidationErrors(
            validateRoutingFlagshipsParams.errors,
          )}`,
        ),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      // Primed capabilities decide which rows count as specialists.
      await primeRouterCatalog(cfg);
      respond(true, { flagships: resolveProviderFlagships(cfg) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.session.get": async ({ params, respond }) => {
    if (!validateRoutingSessionGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.session.get params: ${formatValidationErrors(
            validateRoutingSessionGetParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { sessionKey } = params as { sessionKey: string };
    respond(true, { use: getSessionRoute(sessionKey) ?? null }, undefined);
  },

  "routing.session.set": async ({ params, respond }) => {
    if (!validateRoutingSessionSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.session.set params: ${formatValidationErrors(
            validateRoutingSessionSetParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { sessionKey, use } = params as { sessionKey: string; use?: unknown };
    try {
      if (use === null || use === undefined) {
        setSessionRoute(sessionKey, null);
        respond(true, { ok: true, cleared: true }, undefined);
        return;
      }
      const parsed = SessionRoutingOverrideSchema.safeParse(use);
      if (!parsed.success) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid session route: ${parsed.error.message}`),
        );
        return;
      }
      setSessionRoute(sessionKey, parsed.data);
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.activate": async ({ params, respond }) => {
    if (!validateRoutingActivateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.activate params: ${formatValidationErrors(
            validateRoutingActivateParams.errors,
          )}`,
        ),
      );
      return;
    }
    const p = params as {
      sessionKey: string;
      use: unknown;
      owner: string;
      role?: string;
      ttlMs?: number;
      reason?: string;
    };
    const parsed = SessionRoutingOverrideSchema.safeParse(p.use);
    if (!parsed.success) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid activation route: ${parsed.error.message}`),
      );
      return;
    }
    try {
      activateRoute({
        sessionKey: p.sessionKey,
        use: parsed.data,
        owner: p.owner,
        role: p.role,
        ttlMs: p.ttlMs,
        reason: p.reason,
      });
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.deactivate": async ({ params, respond }) => {
    if (!validateRoutingDeactivateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.deactivate params: ${formatValidationErrors(
            validateRoutingDeactivateParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { sessionKey, owner } = params as { sessionKey: string; owner?: string };
    respond(true, { ok: true, released: deactivateRoute({ sessionKey, owner }) }, undefined);
  },
};

/**
 * Session deletion hook: remove the chat's routing rows together with the
 * session (per-chat route + any activation). Exported for the sessions delete
 * path; the periodic maintenance sweep covers anything this misses.
 */
export function onSessionDeletedCleanupRouting(sessionKey: string): void {
  deleteSessionRoutingRows(sessionKey);
}
