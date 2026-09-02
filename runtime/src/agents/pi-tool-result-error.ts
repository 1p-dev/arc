import type { Agent, AgentToolResult } from "@earendil-works/pi-agent-core";

export function isToolResultErrorStatus(status: unknown): boolean {
  if (typeof status !== "string") {
    return false;
  }
  const normalized = status.trim().toLowerCase();
  if (
    !normalized ||
    normalized === "0" ||
    normalized === "ok" ||
    normalized === "success" ||
    normalized === "completed" ||
    normalized === "running" ||
    // A cancellation the tool was ASKED to perform is a success: the requested
    // end state is exactly what "canceled" reports. The regex below is a
    // last-resort heuristic for tools that declare nothing, and it must not
    // outvote a tool naming the end state it was told to reach.
    //
    // Live on ai.host.example.com at v0.3.169 (2026-08-23T17:26:42Z): a successful
    // `timer` cancel returned `{status:"canceled", timerId, name}` and reached
    // the agent under "the tool call below failed", because "canceled" matches
    // /cancel/. The agent then re-set the timer, twice in four minutes.
    //
    // A tool for which a cancellation IS a failure still says so through
    // `isError` / `ok:false` / `success:false`, all checked before this.
    normalized === "canceled" ||
    normalized === "cancelled"
  ) {
    return false;
  }
  return /error|fail|timeout|timed[_\s-]?out|denied|cancel|abort|invalid|forbidden|unauthori[sz]ed|blocked|reject|not[_\s-]?(?:found|unique)|missing|unsupported/.test(
    normalized,
  );
}

function hasErrorValue(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.isError === true || record.ok === false || record.success === false) {
    return true;
  }
  if (isToolResultErrorStatus(record.status)) {
    return true;
  }
  if (typeof record.error === "string") {
    return record.error.trim().length > 0;
  }
  return record.error !== undefined && record.error !== null && record.error !== false;
}

export function isToolResultError(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const record = result as Record<string, unknown>;
  return hasErrorValue(record) || hasErrorValue(record.details);
}

/**
 * Pi derives ToolResultMessage.isError from whether execute() throws. Easy preserves
 * structured failure results instead, so align the flag before extension result hooks
 * and again before Pi emits or serializes the final tool result.
 */
export function installToolResultErrorAlignment(agent: Pick<Agent, "afterToolCall">): () => void {
  const previousAfterToolCall = agent.afterToolCall;
  const alignedAfterToolCall: NonNullable<Agent["afterToolCall"]> = async (context, signal) => {
    const initialIsError = context.isError || isToolResultError(context.result);
    const alignedContext =
      initialIsError === context.isError ? context : { ...context, isError: initialIsError };
    const override = await previousAfterToolCall?.call(agent, alignedContext, signal);
    const effectiveResult: AgentToolResult<unknown> = {
      ...context.result,
      content: override?.content ?? context.result.content,
      details: override?.details ?? context.result.details,
      usage: override?.usage ?? context.result.usage,
      terminate: override?.terminate ?? context.result.terminate,
    };
    const isError = override?.isError ?? (initialIsError || isToolResultError(effectiveResult));

    if (!override) {
      return isError === context.isError ? undefined : { isError };
    }
    return { ...override, isError };
  };
  agent.afterToolCall = alignedAfterToolCall;
  return () => {
    if (agent.afterToolCall === alignedAfterToolCall) {
      agent.afterToolCall = previousAfterToolCall;
    }
  };
}
