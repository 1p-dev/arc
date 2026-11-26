import { CONFIRM_TOKEN_PREFIX } from "../../agents/confirm/tokens.js";
import { toolRefusalResult } from "../../agents/tools/registry/tool-result.js";
import type { WorkspaceCallerContext } from "../access.js";
import {
  callTextOf,
  WorkspaceConfirmReasonRequiredError,
  WorkspaceConfirmRequiredError,
} from "../cross-project-confirm.js";

/**
 * A workspace tool's part in the confirm step (A-1126-37). The tool's schema only accepts the two fields, in a few
 * words each: the step itself is never described on the tool surface (Frank, 26 Nov 2026 20:14: "it doesnt need to be
 * described on the tool surface, the agent will find out when it's needed"). The `confirm_required` answer carries
 * everything: what is unusual, the token, and the exact way to send the call again.
 */

/** The caller's context for one call of `tool`, carrying that call for its confirm. */
export function withCallConfirm(
  context: WorkspaceCallerContext,
  tool: string,
  params: Record<string, unknown>,
): WorkspaceCallerContext {
  // Only a confirm token counts as one: `workspace_delete_file`'s own `confirm` repeats a path.
  const sent = typeof params.confirm === "string" ? params.confirm.trim() : "";
  const presentedToken = sent.startsWith(CONFIRM_TOKEN_PREFIX) ? sent : undefined; // secret-scan-ok: a one-time confirm token, not a secret
  return {
    ...context,
    confirm: {
      tool,
      call: callTextOf(params),
      state: { confirmed: false },
      ...(presentedToken ? { presented: presentedOf(presentedToken, params.reason) } : {}),
    },
  };
}

/** What the agent sent to confirm: the token, and its reason as given (cleaned where it is read). */
function presentedOf(sent: string, reason: unknown): { token: string; reason: string | undefined } {
  return { token: sent, reason: typeof reason === "string" ? reason : undefined }; // secret-scan-ok: a one-time confirm token, not a secret
}

/** The tool's answer when the access check asked the agent to confirm, or null for any other failure. */
export function confirmAnswerOf(error: unknown): ReturnType<typeof toolRefusalResult> | null {
  if (error instanceof WorkspaceConfirmRequiredError || error instanceof WorkspaceConfirmReasonRequiredError) {
    const message = error.message.slice(error.code.length + 2);
    return toolRefusalResult(error.code, message);
  }
  return null;
}
