import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ROUTER_CONNECTION_NO_SWITCH } from "../../agents/auth-profiles/account-use-refusal.js";
import { writeAccountUse } from "../../agents/auth-profiles/account-use.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { ACCOUNT_USE_BY_OPERATOR, ACCOUNT_USE_LABELS } from "../../canon/account-use.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersPauseInRouterParams,
  validateProvidersSetAccountUseParams,
} from "../protocol/index.js";
import { setRouterAccountPaused } from "../router-panel/account-pause.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * An account's use switches on Accounts (Use in Arc, T-1206, canon `account-use.ts`), and pausing a router account in
 * its router. Admin-scoped, and the operator's own connection alone (`isOperatorCaller`): an agent's tool reaches the
 * gateway over the loopback with the same scope, and an agent uses the `providers` tool's account_use, whose turning
 * on asks the operator on a card. Pausing in the router is the operator's account-window action alone: no agent tool reaches it. The
 * operator's own switch never asks: the confirm for turning a switch on with a vendor's warning is shown by the page
 * before it calls this.
 */

const OPERATOR_ONLY =
  "an account's use switches are the operator's on Accounts; an agent uses the providers tool's account_use, which asks the operator on a card to turn one on";

export const providerAccountUseHandlers: GatewayRequestHandlers = {
  /** Sets one of an account's use switches, recorded as set by the operator now. */
  "providers.setAccountUse": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    if (!validateProvidersSetAccountUseParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountUse params: ${formatValidationErrors(validateProvidersSetAccountUseParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, kind, allowed } = params;
    try {
      const written = await writeAccountUse({
        profileId,
        kind,
        allowed,
        by: ACCOUNT_USE_BY_OPERATOR,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!written.ok) {
        const message =
          written.error === "unknown_account"
            ? `unknown provider account: ${profileId}`
            : written.error === "no_switch"
              ? written.routerConnection
                ? `${profileId}: ${ROUTER_CONNECTION_NO_SWITCH}`
                : `${profileId} has no "${ACCOUNT_USE_LABELS[kind]}" switch`
              : "the account store could not be written";
        respond(
          false,
          undefined,
          errorShape(written.error === "unwritten" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, message),
        );
        return;
      }
      emitCatalogChanged("providers.setAccountUse");
      respond(true, { ok: true, profileId, kind, setting: written.setting }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  /**
   * Pauses or resumes a router account in its router, for every app on it (Use in Arc 03 row 15). A pause is refused
   * while Arc uses the account; the page asks the operator to confirm before it calls this.
   */
  "providers.pauseInRouter": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "pausing an account in its router is the operator's own action on Accounts; no agent can do it",
        ),
      );
      return;
    }
    if (!validateProvidersPauseInRouterParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.pauseInRouter params: ${formatValidationErrors(validateProvidersPauseInRouterParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, paused } = params;
    try {
      const outcome = await setRouterAccountPaused({ profileId, paused, by: "operator" });
      if (!outcome.ok) {
        respond(
          false,
          undefined,
          errorShape(
            outcome.error === "router_refused" || outcome.error === "management_key"
              ? ErrorCodes.UNAVAILABLE
              : ErrorCodes.INVALID_REQUEST,
            outcome.message,
          ),
        );
        return;
      }
      emitCatalogChanged("providers.pauseInRouter");
      respond(true, { ok: true, profileId, routerPaused: outcome.routerPaused }, undefined);
    } catch {
      // Fixed words only: a thrown error's text never goes back to the page.
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The router pause could not be made."));
    }
  },
};
