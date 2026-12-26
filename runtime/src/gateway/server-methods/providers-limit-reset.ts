import { useLimitReset } from "../limit-resets/use-limit-reset.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersUseLimitResetParams,
} from "../protocol/index.js";
import { isDirectOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

const OPERATOR_ONLY =
  "using a limit reset is the operator's own action on Accounts; an agent asks with the providers tool's use_reset, which needs the operator's yes on a card";

export const providerLimitResetHandlers: GatewayRequestHandlers = {
  /** Uses one limit reset on an account, after the page's confirm, and answers with the usage read after it. */
  "providers.useLimitReset": async ({ params, respond, client }) => {
    // An app of the owner's passes as the owner elsewhere, but shows no confirm for this.
    if (!isDirectOwnerOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY));
      return;
    }
    if (!validateProvidersUseLimitResetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.useLimitReset params: ${formatValidationErrors(validateProvidersUseLimitResetParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId, resetId, attemptId } = params;
    const answer = await useLimitReset({ profileId, resetId, attemptId, by: "operator" });
    if (!answer.ok) {
      respond(
        false,
        undefined,
        errorShape(answer.error === "not_saved" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, answer.message, {
          details: { code: answer.error },
        }),
      );
      return;
    }
    respond(true, answer.result, undefined);
  },
};
