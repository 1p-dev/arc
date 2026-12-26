import { AsyncLocalStorage } from "node:async_hooks";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { runBeforeToolCallHook } from "../agents/pi-tools.before-tool-call.js";
import { resolveToolLoopDetectionConfig } from "../agents/pi-tools.js";
import { type AnyAgentTool, ToolInputError } from "../agents/tools/common.js";
import { isOutsideTurnForGate } from "../agents/tools/policy/outside-turn-gate.js";
import { readLegacyRefsInToolArguments } from "../agents/tools/tool-arguments.js";
import { isThrownPlatformRefusal } from "../agents/tools/tool-refusal.js";
import { readHeldRunTurnUseContext } from "../agents/turn-origin.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logWarn } from "../logger.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isSoftwareSessionKey } from "../sessions/session-key-utils.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import type { AgentToolDoorRefusal } from "./agent-tool-door.js";

/**
 * One call through the agent tool door (`agent-tool-door.ts`), after the door
 * has opened and the tool is in its list: the schema's required arguments,
 * the before-tool-call hook (loop detection, plugin blocks), then the tool.
 * The answer is a value either way, so each surface renders it in its own
 * shape: an HTTP status (`tools-invoke-http.ts`) or an MCP tool error.
 */

export type AgentToolDoorOutcome = { ok: true; result: unknown } | AgentToolDoorRefusal;

export type AgentToolDoorCall = {
  cfg: PlayerOneConfig;
  tool: AnyAgentTool;
  agentId: string | undefined;
  sessionKey: string;
  args: Record<string, unknown>;
  /** `/tools/invoke`'s `body.action`, folded into the arguments of a tool whose schema has one. */
  action?: string;
  toolCallId: string;
  /** The run the call acts in, for the before-tool-call hook (the MCP door's current ACP turn). */
  runId?: string;
  /** Resolved turn origin when no runId is held (e.g. a software platform caller on `/tools/invoke`). */
  turnOrigin?: TurnOrigin;
  /** The turn the session holds when no run is held here (the MCP door's `sessionTurnUseContext`, T-1207). */
  useContext?: TurnUseContext;
  /** Explicit owner authorization from the external door (gateway token/password on `/tools/invoke`). */
  ownerAuthorized?: boolean;
  /** Whether the calling agent is sandboxed/jailed (keeps its own jail unchanged). */
  sandboxed?: boolean;
  /**
   * Enforce full JSON-schema validation (`type`, `enum`, `maxLength`, bounds, etc.)
   * on the tool's `parameters` schema (preserving extra-property tolerance when
   * the schema does not set `additionalProperties: false`, #629). Enabled for
   * software callers (`POST /tools/invoke` with `platform-caller` auth or `api` origin).
   */
  strictSchemaValidation?: boolean;
  /**
   * Answer a deliberate refusal the tool throws (`PlatformRefusalError`) by
   * its own sentence, as a 403, rather than as a fault. The MCP door sets it;
   * `/tools/invoke` keeps answering such a throw as it always has.
   */
  refusalsBySentence?: boolean;
};

function mergeActionIntoArgsIfSupported(params: {
  toolSchema: unknown;
  action: string | undefined;
  args: Record<string, unknown>;
}): Record<string, unknown> {
  const { toolSchema, action, args } = params;
  if (!action) {
    return args;
  }
  if (args.action !== undefined) {
    return args;
  }
  // TypeBox schemas are plain objects; many tools define an `action` property.
  const schemaObj = toolSchema as { properties?: Record<string, unknown> } | null;
  const hasAction = Boolean(
    schemaObj && typeof schemaObj === "object" && schemaObj.properties && "action" in schemaObj.properties,
  );
  if (!hasAction) {
    return args;
  }
  return { ...args, action };
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || String(err);
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

/**
 * Required arguments the caller did not supply, by the tool's own schema.
 *
 * The agent-facing dispatch path validates against `parameters`; this door
 * did not, so the same tool had two contracts depending on how it was
 * called. A missing field reached the handler as `undefined` and surfaced as an
 * opaque "tool execution failed" -- naming neither the tool, nor the field, nor
 * the fact that a required parameter was missing -- plus whatever partial state
 * the handler managed before it threw (#638).
 *
 * Only `required` is enforced, and only for arguments that are absent. These
 * schemas set no `additionalProperties`, so an unknown EXTRA property is
 * deliberately accepted and ignored (#629); that is a separate question and is
 * untouched here. A field present but of the wrong type is likewise the
 * handler's business, not this check's.
 */
function missingRequiredToolArgs(toolSchema: unknown, args: Record<string, unknown>): string[] {
  if (!toolSchema || typeof toolSchema !== "object" || Array.isArray(toolSchema)) {
    return [];
  }
  const required = (toolSchema as { required?: unknown }).required;
  if (!Array.isArray(required)) {
    return [];
  }
  return required.filter((name): name is string => typeof name === "string" && args[name] === undefined);
}

function validateDoorToolSchema(
  tool: AnyAgentTool,
  args: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const schema = tool.parameters;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { ok: true, args };
  }
  try {
    const validated = validateToolArguments(
      { name: tool.name, description: tool.description ?? "", parameters: schema as never },
      { type: "toolCall", id: "", name: tool.name, arguments: args },
    );
    return {
      ok: true,
      args:
        validated && typeof validated === "object" && !Array.isArray(validated)
          ? (validated as Record<string, unknown>)
          : args,
    };
  } catch (err) {
    return { ok: false, message: getErrorMessage(err) || "invalid tool arguments" };
  }
}

function resolveToolInputErrorStatus(err: unknown): number | null {
  if (err instanceof ToolInputError) {
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" ? status : 400;
  }
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return null;
  }
  const name = (err as { name?: unknown }).name;
  if (name !== "ToolInputError" && name !== "ToolAuthorizationError") {
    return null;
  }
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") {
    return status;
  }
  return name === "ToolAuthorizationError" ? 403 : 400;
}

function toolError(status: number, message: string): AgentToolDoorRefusal {
  return { ok: false, status, error: { type: "tool_error", message } };
}

const directOwnerDoorInvoke = new AsyncLocalStorage<boolean>();

/** True while running a call invoked directly through the owner-authenticated tool door. */
export function isDirectOwnerDoorInvoke(): boolean {
  return directOwnerDoorInvoke.getStore() === true;
}

export async function invokeAgentDoorTool(call: AgentToolDoorCall): Promise<AgentToolDoorOutcome> {
  // A tool called through the door is outside the run's own async chain: it acts in the turn its run holds (a coding
  // harness's ACP turn), so a key it asks for is judged by that turn (agents/turn-use-scope.ts, T-1207). With no run
  // held, it is judged an unknown turn at the key doors.
  const turn = readHeldRunTurnUseContext(call.runId) ?? call.useContext;
  const run = () => (turn ? runInTurnUseScope(turn, () => invokeInTurn(call)) : invokeInTurn(call));
  return call.ownerAuthorized === true ? directOwnerDoorInvoke.run(true, run) : run();
}

async function invokeInTurn(call: AgentToolDoorCall): Promise<AgentToolDoorOutcome> {
  const { tool, agentId, sessionKey, toolCallId } = call;
  const toolName = tool.name;
  try {
    // A caller's stored body (a script, a scheduled job) may carry a vault or
    // connection ref under a pre-rename provider; it is read as the agent
    // path reads it (`readLegacyRefsInToolArguments`).
    const toolArgs = readLegacyRefsInToolArguments(
      toolName,
      mergeActionIntoArgsIfSupported({
        toolSchema: tool.parameters,
        action: call.action,
        args: call.args,
      }),
    ) as Record<string, unknown>;
    // Enforce the schema's own contract before the handler can see a hole in it.
    const missingRequired = missingRequiredToolArgs(tool.parameters, toolArgs);
    if (missingRequired.length > 0) {
      return toolError(
        400,
        `${toolName}: missing required ${missingRequired.length === 1 ? "parameter" : "parameters"}: ${missingRequired.join(", ")}`,
      );
    }
    let validatedArgs = toolArgs;
    if (call.strictSchemaValidation === true || call.turnOrigin?.origin === "api") {
      const schemaCheck = validateDoorToolSchema(tool, toolArgs);
      if (!schemaCheck.ok) {
        return toolError(400, schemaCheck.message);
      }
      validatedArgs = schemaCheck.args;
    }
    const hookResult = await runBeforeToolCallHook({
      toolName,
      params: validatedArgs,
      toolCallId,
      ctx: {
        agentId,
        sessionKey,
        ...(call.runId ? { runId: call.runId } : {}),
        ...(call.turnOrigin ? { turnOrigin: call.turnOrigin } : {}),
        ...(call.useContext ? { useContext: call.useContext } : {}),
        ...(call.ownerAuthorized ? { ownerAuthorized: true } : {}),
        ...(call.sandboxed !== undefined ? { sandboxed: call.sandboxed } : {}),
        enforceOutsideTurnGate: true,
        loopDetection: resolveToolLoopDetectionConfig({ cfg: call.cfg, agentId }),
      },
    });
    if (hookResult.blocked) {
      return {
        ok: false,
        status: 403,
        error: { type: hookResult.code ?? "tool_call_blocked", message: hookResult.reason },
      };
    }
    const outsideCaller =
      call.sandboxed === true ||
      isSoftwareSessionKey(sessionKey) ||
      isOutsideTurnForGate({
        ownerAuthorized: call.ownerAuthorized,
        turnOrigin: call.turnOrigin,
        runId: call.runId,
        useContext: call.useContext,
      });
    const result = await tool.execute(toolCallId, hookResult.params);
    return { ok: true, result: outsideCaller ? shortenOwnerFailureIn(result) : result };
  } catch (err) {
    const outsideCaller =
      call.sandboxed === true ||
      isSoftwareSessionKey(sessionKey) ||
      isOutsideTurnForGate({
        ownerAuthorized: call.ownerAuthorized,
        turnOrigin: call.turnOrigin,
        runId: call.runId,
        useContext: call.useContext,
      });
    const rawMessage = getErrorMessage(err);
    const visibleMessage = outsideCaller ? shortenOwnerFailureIn(rawMessage) : rawMessage;
    const inputStatus = resolveToolInputErrorStatus(err);
    if (inputStatus !== null) {
      return toolError(inputStatus, visibleMessage || "invalid tool arguments");
    }
    if (call.refusalsBySentence && isThrownPlatformRefusal(err)) {
      return {
        ok: false,
        status: 403,
        error: { type: "tool_refused", message: visibleMessage },
      };
    }
    // Named by its tool and session, since a harness's `tools_call` and `/tools/invoke` both reach it by another name.
    logWarn(`tools-invoke: tool execution failed tool=${toolName} session=${sessionKey}: ${String(err)}`);
    return toolError(500, "tool execution failed");
  }
}
