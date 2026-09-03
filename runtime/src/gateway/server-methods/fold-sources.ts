import { getFoldSourcesService } from "../../knowledge/fold-sources/default-service.js";
import {
  FoldSourcesError,
  type FoldSourceCreateInput,
  type FoldSourceDeleteInput,
  type FoldSourcesListInput,
  type FoldSourceUpdateInput,
} from "../../knowledge/fold-sources/types.js";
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
 */

function rpcError(error: unknown): Record<string, unknown> {
  if (error instanceof FoldSourcesError) {
    return {
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    error: "fold_sources_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

export const foldSourcesHandlers: GatewayRequestHandlers = {
  "fold_sources.list": async ({ params, respond }) => {
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.list((params ?? {}) as FoldSourcesListInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.create": async ({ params, respond }) => {
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.create((params ?? {}) as FoldSourceCreateInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.update": async ({ params, respond }) => {
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.update((params ?? {}) as FoldSourceUpdateInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },

  "fold_sources.delete": async ({ params, respond }) => {
    try {
      const service = await getFoldSourcesService();
      respond(true, await service.delete((params ?? {}) as FoldSourceDeleteInput, { actor: "ui" }));
    } catch (error) {
      respond(false, rpcError(error));
    }
  },
};
