import { toolCallConfirmOf } from "../../agents/confirm/call.js";
import { toolRefusalResult } from "../../agents/tools/registry/tool-result.js";
import type { WorkspaceCallerContext } from "../access.js";
import { WorkspaceConfirmReasonRequiredError, WorkspaceConfirmRequiredError } from "../cross-project-confirm.js";

/**
 * A workspace tool's part in the confirm step (A-1126-37). The tool's schema only accepts the two fields, in a few
 * words each: the step itself is never described on the tool surface (Frank, 26 Nov 2026 20:14: "it doesnt need to be
 * described on the tool surface, the agent will find out when it's needed"). The `confirm_required` answer carries
 * everything: what is unusual, the token, and the exact way to send the call again.
 */

/** The caller's context for one call of `tool`, carrying that call for its confirm (`agents/confirm/call.ts`). */
export function withCallConfirm(
  context: WorkspaceCallerContext,
  tool: string,
  params: Record<string, unknown>,
): WorkspaceCallerContext {
  return { ...context, confirm: toolCallConfirmOf(tool, params) };
}

/** The tool's answer when the access check asked the agent to confirm, or null for any other failure. */
export function confirmAnswerOf(error: unknown): ReturnType<typeof toolRefusalResult> | null {
  if (error instanceof WorkspaceConfirmRequiredError || error instanceof WorkspaceConfirmReasonRequiredError) {
    const message = error.message.slice(error.code.length + 2);
    return toolRefusalResult(error.code, message);
  }
  return null;
}
