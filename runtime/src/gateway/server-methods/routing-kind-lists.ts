import { canonicalModelKey } from "../../agents/model-key.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import { isListedKind, type KindStoredLists } from "../../agents/routing/kind-resolver.js";
import { productionKindSources } from "../../agents/routing/kind-sources.js";
import {
  readKindLists,
  readModelSwitches,
  resetKindLists,
  setModelSwitch,
  writeKindLists,
  writeKindOrder,
} from "../../agents/routing/store.js";
import { loadConfig } from "../../config/config.js";
import { indexesMovedBy, startEmbeddingRebuild } from "../../memory/embedding-rebuild.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingKindOrderSetParams,
  validateRoutingKindResetParams,
  validateRoutingKindSetParams,
  validateRoutingModelSetSwitchParams,
} from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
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
 * A kind's order and its models' switches, kept in the routing store beside the
 * rest of the routing data (routable model lists plan, phase 4; the routing
 * experience, section 05, split what was one write into two).
 *
 * - `routing.kind.order.set` writes a kind's ORDER: the rows in the order the
 *   operator drew them. It sets no switch, so a drag never marks a row as placed.
 * - `routing.model.setSwitch` writes ONE model's switch for a kind: "always"
 *   (allowed), "never" (blocked), or null (it follows its account again).
 * - `routing.kind.set` is the older write of both lists whole: `routable`
 *   becomes the order and `notRoutable` the blocked models. It sets no "always".
 * - `routing.kind.reset` returns the kind to its default order and clears its
 *   switches. A change applies from the next call.
 *
 * Blocking is free to an agent. Allowing a model, or taking a block away,
 * makes it usable automatically, so it is the operator's.
 */
/** A kind's lists as they would stand once one model's switch is written. */
function listsAfterSwitch(kind: string, key: string, modelSwitch: "always" | "never" | null): KindStoredLists {
  const stored = readKindLists(kind);
  const without = (keys: readonly string[] | undefined) => (keys ?? []).filter((entry) => entry !== key);
  return {
    routable: stored.routable,
    notRoutable: modelSwitch === "never" ? [...without(stored.notRoutable), key] : without(stored.notRoutable),
    allowed: modelSwitch === "always" ? [...without(stored.allowed), key] : without(stored.allowed),
  };
}

const OPERATOR_LIFTS_A_BLOCK =
  "lifting a block on a model is the operator's: they do it on the kind's page. An agent may block a model, not unblock one";

/** A row's key as the stores keep it: a `provider/model` key canonical, a provider id as it is. */
function canonicalKey(key: string): string {
  return canonicalModelKey(key);
}

export const routingKindListsHandlers: GatewayRequestHandlers = {
  "routing.kind.set": async ({ params, respond, client }) => {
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
    // This write replaces the blocked models: one a stored block is missing from is a block lifted, which makes the
    // model automatic again, so it is the operator's.
    const stillBlocked = new Set(notRoutable.filter((key) => !routable.includes(key)));
    if (!isOperatorCaller(client) && readModelSwitches(kind).blocked.some((key) => !stillBlocked.has(key))) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_LIFTS_A_BLOCK));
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

  "routing.kind.order.set": async ({ params, respond, client }) => {
    if (!validateRoutingKindOrderSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.kind.order.set params: ${formatValidationErrors(validateRoutingKindOrderSetParams.errors)}`,
        ),
      );
      return;
    }
    const { kind, order, confirmRebuild } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no order of its own`));
      return;
    }
    try {
      const keys = order.map(canonicalKey);
      const gate =
        kind === "embedding"
          ? embeddingsWriteGate(
              { ...readKindLists(kind), routable: keys },
              confirmRebuild === true && isOperatorCaller(client),
              respond,
            )
          : { proceed: true, rebuild: [] as StartedTargets };
      if (!gate.proceed) {
        return;
      }
      await writeKindOrder(kind, keys);
      emitRouteEvent({ type: "route.table_updated" });
      if (gate.rebuild.length > 0) {
        await startConfirmedRebuild(gate.rebuild);
      }
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.model.setSwitch": async ({ params, respond, client }) => {
    if (!validateRoutingModelSetSwitchParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.model.setSwitch params: ${formatValidationErrors(validateRoutingModelSetSwitchParams.errors)}`,
        ),
      );
      return;
    }
    const { kind, modelKey: rawKey } = params;
    const modelSwitch = params.switch;
    const key = canonicalKey(rawKey);
    try {
      // Blocking is free. Allowing a model, or taking a block away, lets Player One use it by itself:
      // the operator's call. Taking an allow away is a block of a kind, and free.
      const current = readModelSwitches(kind);
      const makesItAutomatic = modelSwitch === "always" || (modelSwitch === null && current.blocked.includes(key));
      if (makesItAutomatic && !isOperatorCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "allowing a model is the operator's: they do it on the kind's page, or an agent asks them first",
          ),
        );
        return;
      }
      // A switch can move the first row of the embeddings order, which only a confirmed rebuild may do.
      const gate =
        kind === "embedding"
          ? embeddingsWriteGate(
              listsAfterSwitch(kind, key, modelSwitch),
              // Only the operator's own yes confirms a rebuild; an agent's call that says so is read as not confirmed.
              params.confirmRebuild === true && isOperatorCaller(client),
              respond,
            )
          : { proceed: true, rebuild: [] as StartedTargets };
      if (!gate.proceed) {
        return;
      }
      const changed = setModelSwitch(kind, key, modelSwitch);
      if (changed) {
        emitRouteEvent({ type: "route.table_updated" });
      }
      if (gate.rebuild.length > 0) {
        await startConfirmedRebuild(gate.rebuild);
      }
      respond(true, { ok: true, kind, changed }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.kind.reset": async ({ params, respond, client }) => {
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
    // A reset clears the kind's blocks with the rest, which makes those models automatic again: the operator's.
    if (!isOperatorCaller(client) && readModelSwitches(kind).blocked.length > 0) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_LIFTS_A_BLOCK));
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
