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
    normalized === "running"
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
