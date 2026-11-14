import { emitRouteEvent } from "../../agents/routing/events.js";
import { isListedKind, type KindStoredLists } from "../../agents/routing/kind-resolver.js";
import { productionKindSources } from "../../agents/routing/kind-sources.js";
import { resetKindLists, writeKindLists } from "../../agents/routing/store.js";
import { loadConfig } from "../../config/config.js";
import { indexesMovedBy, startEmbeddingRebuild } from "../../memory/embedding-rebuild.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingKindResetParams,
  validateRoutingKindSetParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

type Respond = Parameters<GatewayRequestHandlers[string]>[0]["respond"];

/**
 * Embeddings is a bound kind (routable model lists plan, phase 7): its order chooses the model a NEW index is built
 * on, and moving another row to the top of it would leave an index that exists on another model, which only a
 * rebuild moves. The write is refused, naming the agents, until the operator confirms the rebuild
 * (`confirmRebuild`); a confirmed write starts the rebuild of those indexes, in the background. `lists` are the
 * lists after the write (null for a reset, which is the default order).
 */
function embeddingsWriteGate(
  lists: KindStoredLists | null,
  confirmRebuild: boolean | undefined,
  respond: Respond,
): { proceed: boolean; rebuild: StartedTargets } {
  const moved = indexesMovedBy(loadConfig(), {
    sources: { ...productionKindSources("embedding"), stored: () => lists ?? { routable: [], notRoutable: [] } },
  });
  if (moved.length === 0) {
    return { proceed: true, rebuild: [] };
  }
  if (confirmRebuild !== true) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "Changing the first embedding model rebuilds the memory index on it, and search is blind until it finishes. Confirm the rebuild to change it.",
        {
          details: {
            reason: "embedding_rebuild_needs_confirmation",
            indexes: moved.map((entry) => ({ agentId: entry.agentId, built: entry.built, wants: entry.wants })),
          },
        },
      ),
    );
    return { proceed: false, rebuild: [] };
  }
  // The rebuild is of the indexes the operator was asked about, on the models they were shown, and nothing else.
  return {
    proceed: true,
    rebuild: moved.flatMap((entry) => (entry.wants ? [{ agentId: entry.agentId, to: entry.wants }] : [])),
  };
}

type StartedTargets = Array<{ agentId: string; to: { provider: string; model: string } }>;

/** After a confirmed write: the rebuild of the indexes the operator was asked about. Never throws. */
async function startConfirmedRebuild(targets: StartedTargets): Promise<void> {
  try {
    await startEmbeddingRebuild({ cfg: loadConfig(), confirmed: true, targets });
  } catch {
    // The write stands; the page shows the index as differing, and the operator can start the rebuild again.
  }
}

/**
 * `routing.kind.set` and `routing.kind.reset`: the two lists of a kind that is
 * not chat (routable model lists plan, phase 4), kept in the routing store
 * beside the rest of the routing data. The page writes both lists whole; reset
 * returns the kind to its default order. A change applies from the next call.
 */
export const routingKindListsHandlers: GatewayRequestHandlers = {
  "routing.kind.set": async ({ params, respond }) => {
    if (!validateRoutingKindSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.kind.set params: ${formatValidationErrors(validateRoutingKindSetParams.errors)}`,
        ),
      );
      return;
    }
    const { kind, routable, notRoutable, confirmRebuild } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    try {
      const gate =
        kind === "embedding"
          ? embeddingsWriteGate({ routable, notRoutable }, confirmRebuild, respond)
          : { proceed: true, rebuild: [] as StartedTargets };
      if (!gate.proceed) {
        return;
      }
      await writeKindLists(kind, { routable, notRoutable });
      emitRouteEvent({ type: "route.table_updated" });
      if (gate.rebuild.length > 0) {
        await startConfirmedRebuild(gate.rebuild);
      }
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.kind.reset": async ({ params, respond }) => {
    if (!validateRoutingKindResetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.kind.reset params: ${formatValidationErrors(validateRoutingKindResetParams.errors)}`,
        ),
      );
      return;
    }
    const { kind, confirmRebuild } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    try {
      const gate =
        kind === "embedding"
          ? embeddingsWriteGate(null, confirmRebuild, respond)
          : { proceed: true, rebuild: [] as StartedTargets };
      if (!gate.proceed) {
        return;
      }
      await resetKindLists(kind);
      emitRouteEvent({ type: "route.table_updated" });
      if (gate.rebuild.length > 0) {
        await startConfirmedRebuild(gate.rebuild);
      }
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
