/**
 * A thrown tool error, as the tool result the model reads.
 *
 * One conversion for every place a tool call can throw past its tool: the
 * tool-definition boundary (`pi-tool-definition-adapter.ts`) and `tools_load`'s
 * transparent autoload (`pi-embedded-runner/live-tool-attach.ts`), which runs
 * the call the model carried once the tool is attached. The autoload used to
 * catch whatever its call threw and hand back the bare load result, so a
 * refused argument read as `{status:"ok", loaded:[...]}` and the call vanished
 * (live on mai at 238aae5ff: `workspace_list_files` with `pathh` was refused,
 * logged, and the model never heard).
 *
 * The level follows the KIND of failure, and the message does not move: a
 * refusal is the same line at warn, which a census counts separately and a text
 * search still finds. Every other failure -- a thrown bug, a timeout, an
 * `UNAVAILABLE` -- stays at error. The verdict belongs to `tool-refusal.ts`,
 * which the save_memory nudge reads too.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { logDebug, logError, logWarn } from "../../logger.js";
import { jsonResult } from "./common.js";
import { ToolArgumentRefusalError } from "./tool-arguments.js";
import { classifyToolError } from "./tool-error-context.js";
import {
  isGatewayInvalidRequestRefusal,
  isThrownPlatformRefusal,
  readThrownPlatformRefusalCode,
  TOOL_REFUSAL_RESULT_FIELD,
} from "./tool-refusal.js";

function describeThrown(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    const message = err.message?.trim() ? err.message : String(err);
    return { message, stack: err.stack };
  }
  return { message: String(err) };
}

/** Did the call stop because the run was aborted? Those propagate; they are
 *  not the call's answer. */
export function isToolAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");
}

export function toolErrorResultFromThrown(params: { toolName: string; error: unknown }): AgentToolResult<unknown> {
  const { toolName, error } = params;
  // An argument refusal already is the coded envelope; answer with it, marked,
  // rather than wrapping its serialised form in a second envelope.
  if (error instanceof ToolArgumentRefusalError) {
    logWarn(`tools: ${toolName} failed: ${error.envelope.message}`);
    return jsonResult({ ...error.envelope, [TOOL_REFUSAL_RESULT_FIELD]: true });
  }
  const described = describeThrown(error);
  if (described.stack && described.stack !== described.message) {
    logDebug(`tools: ${toolName} failed stack:\n${described.stack}`);
  }
  // BOTH throw-path vocabularies. `gatewayCode` is how a refused RPC arrives;
  // `PlatformRefusalError` is how a tool that decides for itself says the same
  // thing. The exec gates are the second kind, and until they carried the mark
  // every one of them reached the boundary as a bare Error and was recorded as a
  // fault (0.3.212 shakedown, abnormality 2).
  const refusal = isGatewayInvalidRequestRefusal(error) || isThrownPlatformRefusal(error);
  const refusalCode = readThrownPlatformRefusalCode(error);
  // "tools: ..." and not "[tools] ...": logger.ts routes a subsystem-PREFIXED
  // message to the subsystem logger, which writes each sink once at the level it
  // was given; a bracketed message went down the console arm AND the root file
  // logger, so one refusal left two records (0.3.208 shakedown).
  const failureLine = `tools: ${toolName} failed: ${described.message}`;
  if (refusal) {
    logWarn(failureLine);
  } else {
    logError(failureLine);
  }
  // Universal producer: every thrown tool error gets a best-effort structured
  // kind, even when the tool author did nothing. Conservative -- only attached
  // when classification is confident. See tool-error-context.ts.
  const errorContext = classifyToolError(described.message);
  return jsonResult({
    status: "error",
    tool: toolName,
    error: described.message,
    ...(refusalCode ? { code: refusalCode } : {}),
    // Carried on the envelope because `gatewayCode` does not survive the
    // flattening to a sentence, and the save_memory nudge reads the envelope.
    ...(refusal ? { [TOOL_REFUSAL_RESULT_FIELD]: true } : {}),
    ...(errorContext ? { errorContext } : {}),
  });
}
