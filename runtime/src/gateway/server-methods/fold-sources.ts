import { getFoldSourcesService } from "../../knowledge/fold-sources/default-service.js";
import { foldSourcesRefusal } from "../../knowledge/fold-sources/store-errors.js";
import {
  type FoldSourceCreateInput,
  type FoldSourceDeleteInput,
  type FoldSourcesListInput,
  type FoldSourceUpdateInput,
} from "../../knowledge/fold-sources/types.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import { FOLD_SOURCES_REFUSALS, withRefusalLog } from "./refusal-log.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The `fold_sources.*` runtime methods: manual Fold source management for the
 * Knowledge UI's Fold Sources tab (first-class database rows with vault-native
 * credentials).
 *
 * Core handlers since plugin-migration chunk 23 (bodies verbatim from the
 * plugin's `rpc/fold-sources.ts`, cutover batch 2; the registrar's optional
 * service injection became the test's `vi.mock` of `default-service.ts`,
 * because a core handler map has no registration call to inject through). The
 * four were already classified by name in `method-scopes.ts` while
 * plugin-registered -- `list` READ, the three mutations WRITE -- so the
 * cutover changes nothing about what they resolve to.
 *
 * Every refusal is logged once with its code and, for a Fold Space, Fold's
 * code and status (`refusal-log.ts`).
 */

function rpcError(error: unknown): Record<string, unknown> {
  // A page never shows a code: a store refusal comes back as its sentence (`store-errors.ts`).
  const refusal = foldSourcesRefusal(error, FOLD_SOURCES_REFUSALS.faultCode);
  return {
    error: refusal.code,
    message: refusal.message,
    ...(refusal.details ? { details: refusal.details } : {}),
  };
}

const handlers: GatewayRequestHandlers = {
  "fold_sources.list": async ({ params, respond }) => {
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.list((params ?? {}) as FoldSourcesListInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.create": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may create Fold sources." });
      return;
    }
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.create((params ?? {}) as FoldSourceCreateInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.update": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update Fold sources." });
      return;
    }
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.update((params ?? {}) as FoldSourceUpdateInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.delete": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may delete Fold sources." });
      return;
    }
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.delete((params ?? {}) as FoldSourceDeleteInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },
};

export const foldSourcesHandlers: GatewayRequestHandlers = withRefusalLog(handlers, FOLD_SOURCES_REFUSALS);
