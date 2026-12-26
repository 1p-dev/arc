import {
  AccountWaitsForAnswerError,
  ModelBillingChangedError,
  NamedAccountsChangedError,
  ModelYesNoRoomError,
  ModelYesNotAskedError,
  NoMatchingAccountForModelError,
  placeAccountForAllowedModel,
} from "../../agents/auth-profiles/account-place.js";
import { AccountsNotSavedError } from "../../agents/auth-profiles/save-accounts.js";
import { billingPhraseServingKind } from "../../agents/model-billing.js";
import { canonicalModelKey } from "../../agents/model-key.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import { isListedKind } from "../../agents/routing/kind-resolver.js";
import {
  readModelSwitches,
  resetKindLists,
  setModelSwitch,
  writeKindLists,
  writeKindOrder,
} from "../../agents/routing/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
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
import { forgetProviderOrders } from "./kind-positions.js";
import {
  ASKED_ACCOUNTS_CHANGED_MESSAGE,
  BILLING_CHANGED_MESSAGE,
  OUTDATED_PAGE_BILLING_MESSAGE,
} from "./shown-billing-messages.js";
import type { GatewayRequestHandlers } from "./types.js";

const placeLog = createSubsystemLogger("gateway/providers");

/**
 * A kind's order and its models' switches, kept in the routing store beside the
 * rest of the routing data (routable model lists plan, phase 4; the routing
 * experience, section 05, split what was one write into two).
 *
 * - `routing.kind.order.set` writes a kind's ORDER: the rows in the order the
 *   operator drew them. It sets no switch, so a drag never marks a row as placed.
 * - `routing.model.setSwitch` writes ONE model's switch for a kind: "always"
 *   (allowed), "never" (blocked), "off" (turned off for the kind: it serves
 *   nothing there, named or not), or null (it follows its account again).
 *   Chat has no off: a chat model the operator never wants is ignored. Turning
 *   one off keeps the switch it had, which `models.purposes` sends as the off
 *   row's `offFrom`, and the page's Turn back on writes exactly that.
 * - `routing.kind.set` is the older write of both lists whole: `routable`
 *   becomes the order and `notRoutable` the blocked models. It sets no "always".
 * - `routing.kind.reset` returns the kind to its default order and clears its
 *   switches. A change applies from the next call.
 *
 * Blocking, and turning a model off, is free to an agent. Allowing a model, or
 * taking a block away, makes it usable automatically, and turning one back on
 * makes it usable at all, so each is the operator's.
 */
const OPERATOR_LIFTS_A_BLOCK =
  "lifting a block on a model is the operator's: they do it on the kind's page. An agent may block a model, not unblock one";

const OPERATOR_TURNS_BACK_ON =
  "turning a model back on is the operator's: they do it under Turned off on the kind's page. An agent may turn a model off, not on";

const CHAT_HAS_NO_OFF =
  "chat has no Turn off: a chat model the operator never wants is ignored (Routing & Models → Chat & Rules), which is off for every kind";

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
    const { kind, routable, notRoutable } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    // This write replaces the blocked models: one a stored block is missing from is a block lifted, which makes the
    // model automatic again, so it is the operator's. It never touches a model turned off (writeKindLists keeps it).
    const stillBlocked = new Set(notRoutable.filter((key) => !routable.includes(key)));
    if (!isOperatorCaller(client) && readModelSwitches(kind).blocked.some((key) => !stillBlocked.has(key))) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_LIFTS_A_BLOCK));
      return;
    }
    try {
      await writeKindLists(kind, { routable, notRoutable });
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.kind.order.set": async ({ params, respond }) => {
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
    const { kind, order } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no order of its own`));
      return;
    }
    try {
      await writeKindOrder(kind, order.map(canonicalKey));
      emitRouteEvent({ type: "route.table_updated" });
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
    if (modelSwitch === "off" && kind === "chat") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, CHAT_HAS_NO_OFF));
      return;
    }
    try {
      // Blocking is free, and so is turning a model off. Allowing a model, or taking a block away, lets Player One use
      // it by itself: the operator's call. Taking an allow away is a block of a kind, and free. Any move off "off"
      // makes the model serve again, so it is the operator's too.
      const current = readModelSwitches(kind);
      if (current.off.includes(key) && modelSwitch !== "off" && !isOperatorCaller(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_TURNS_BACK_ON));
        return;
      }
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
      // Place the matching account before writing the allow switch so a refusal leaves both unchanged.
      let placedAccount: string | undefined;
      let changed = false;
      if (modelSwitch === "always") {
        const slash = key.indexOf("/");
        const rowProvider = slash >= 0 ? key.slice(0, slash) : key;
        const rowModelId = slash >= 0 ? key.slice(slash + 1) : undefined;
        try {
          placedAccount = await placeAccountForAllowedModel({
            provider: rowProvider,
            kind,
            ...(rowModelId ? { modelId: rowModelId } : {}),
            rowPhrase: billingPhraseServingKind(rowProvider, kind, rowModelId),
            via: "page",
            named: (params.accounts ?? []).map(({ id, ...shown }) => ({ profileId: id, ...shown })),
            commit: () => {
              changed = setModelSwitch(kind, key, modelSwitch);
            },
          });
        } catch (err) {
          if (
            err instanceof NoMatchingAccountForModelError ||
            err instanceof AccountWaitsForAnswerError ||
            err instanceof ModelYesNoRoomError
          ) {
            respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, err.message));
            return;
          }
          if (err instanceof NamedAccountsChangedError) {
            respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ASKED_ACCOUNTS_CHANGED_MESSAGE));
            return;
          }
          if (err instanceof ModelBillingChangedError || err instanceof ModelYesNotAskedError) {
            const message =
              err instanceof ModelYesNotAskedError ? OUTDATED_PAGE_BILLING_MESSAGE : BILLING_CHANGED_MESSAGE;
            respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
            return;
          }
          if (err instanceof AccountsNotSavedError) {
            // The account may have stayed on: an open page has to show that, since the message sends the person there.
            forgetProviderOrders();
            emitCatalogChanged("routing.model.setSwitch");
            respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, err.message));
            return;
          }
          throw err;
        }
      } else {
        changed = setModelSwitch(kind, key, modelSwitch);
      }
      if (placedAccount) {
        forgetProviderOrders();
        emitCatalogChanged("routing.model.setSwitch");
        placeLog.info(`evt=account_place provider=${key.split("/")[0]} kind=${kind} place=routable via=model_allowed`);
      }
      if (changed || placedAccount) {
        emitRouteEvent({ type: "route.table_updated" });
      }
      respond(true, { ok: true, kind, changed, ...(placedAccount ? { placedAccount } : {}) }, undefined);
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
    const { kind } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    // A reset clears the kind's blocks and its models turned off with the rest, which makes those models automatic,
    // or usable, again: the operator's.
    const switches = readModelSwitches(kind);
    if (!isOperatorCaller(client) && (switches.blocked.length > 0 || switches.off.length > 0)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          switches.off.length > 0 ? OPERATOR_TURNS_BACK_ON : OPERATOR_LIFTS_A_BLOCK,
        ),
      );
      return;
    }
    try {
      await resetKindLists(kind);
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
