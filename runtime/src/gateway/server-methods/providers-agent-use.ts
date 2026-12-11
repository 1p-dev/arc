import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { setAccountAgentUse } from "../../agents/auth-profiles/agent-use.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { AGENT_USE_BY_OPERATOR } from "../../canon/agent-use.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersSetAgentUseParams,
} from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * An account's "Let my agents use it" switch on Accounts (A-1127-11, canon `agent-use.ts`). Admin-scoped, and the
 * operator's own connection alone (`isOperatorCaller`): an agent's tool reaches the gateway over the loopback with the
 * same scope, and an agent turns the switch on only with the operator's yes on the `providers` tool's card.
 */

const OPERATOR_ONLY =
  "the \"Let my agents use it\" switch is the operator's on Accounts; an agent sets it with the providers tool's agent_use, whose turning on asks the operator on a card";

export const providerAgentUseHandlers: GatewayRequestHandlers = {
  /** Sets one sign-in account's "Let my agents use it" switch, recorded as set by the operator now. */
  "providers.setAgentUse": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    if (!validateProvidersSetAgentUseParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAgentUse params: ${formatValidationErrors(validateProvidersSetAgentUseParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, allowed } = params;
    try {
      const written = await setAccountAgentUse({
        profileId,
        allowed,
        by: AGENT_USE_BY_OPERATOR,
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!written.ok) {
        const message =
          written.error === "unknown_account"
            ? `unknown provider account: ${profileId}`
            : written.error === "no_switch"
              ? `${profileId} is no sign-in, so it has no agent-use switch`
              : "the account store could not be written";
        respond(
          false,
          undefined,
          errorShape(written.error === "unwritten" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, message),
        );
        return;
      }
      emitCatalogChanged("providers.setAgentUse");
      respond(true, { ok: true, profileId, agentUse: written.setting }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
