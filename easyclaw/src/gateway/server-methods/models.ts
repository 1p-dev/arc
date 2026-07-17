import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { buildAllowedModelSet, modelKey } from "../../agents/model-selection.js";
import { collectRoutedModelKeys } from "../../agents/routing/router.js";
import { loadConfig } from "../../config/config.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateModelsListParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

export const modelsHandlers: GatewayRequestHandlers = {
  "models.list": async ({ params, respond, context }) => {
    if (!validateModelsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid models.list params: ${formatValidationErrors(validateModelsListParams.errors)}`,
        ),
      );
      return;
    }
    try {
      const catalog = await context.loadGatewayModelCatalog();
      const cfg = loadConfig();
      const { allowedCatalog } = buildAllowedModelSet({
        cfg,
        catalog,
        defaultProvider: DEFAULT_PROVIDER,
      });
      const base = allowedCatalog.length > 0 ? allowedCatalog : catalog;
      // Annotate reachability-by-routing so pickers can show "manual only" on
      // models excluded from every chain (#181). Fail-open: if the routing
      // store is unavailable the field is simply absent — the list itself must
      // never break over an annotation. Copies, never mutates: catalogue
      // entries are shared cached objects.
      const routedKeys = (() => {
        try {
          return collectRoutedModelKeys(cfg);
        } catch {
          return null;
        }
      })();
      const models = routedKeys
        ? base.map((entry) => ({ ...entry, routed: routedKeys.has(modelKey(entry.provider, entry.id)) }))
        : base;
      respond(true, { models }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // Single-model lookup: returns one catalogue entry's display metadata for a
  // given provider+id, so a UI surface that only needs to show the CURRENT model
  // (the composer model chip / context gauge) doesn't have to pull the whole
  // ~120 KB catalogue. Reuses the same in-process cached catalogue as models.list
  // -- a hit never rebuilds it. Responds `{ model: null }` for an unknown id
  // (never an error) so a stale/renamed id degrades gracefully.
  "models.get": async ({ params, respond, context }) => {
    const p = (params ?? {}) as { provider?: unknown; id?: unknown };
    const provider = typeof p.provider === "string" ? p.provider.trim() : "";
    const id = typeof p.id === "string" ? p.id.trim() : "";
    if (!provider || !id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "models.get requires non-empty provider and id"),
      );
      return;
    }
    try {
      const catalog = await context.loadGatewayModelCatalog();
      const model = catalog.find((e) => e.provider === provider && e.id === id) ?? null;
      respond(true, { model }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
