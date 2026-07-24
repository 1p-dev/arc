import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

const SessionsYieldToolSchema = Type.Object({
  message: Type.Optional(Type.String()),
});

const DEPRECATION_WARNING =
  "DEPRECATED: sessions_yield is a legacy turn-based waiting mechanism. Do not use it for teammate replies. Use teammate start/send; central delivery steers an active recipient or starts an idle turn. Update durable notes, memory, prompts, or skills that name sessions_yield.";

export function createSessionsYieldTool(opts?: {
  sessionId?: string;
  onYield?: (message: string) => Promise<void> | void;
}): AnyAgentTool {
  return {
    label: "Yield",
    name: "sessions_yield",
    description: DEPRECATION_WARNING,
    parameters: SessionsYieldToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const message = readStringParam(params, "message") || "Turn yielded.";
      if (!opts?.sessionId) {
        return jsonResult({
          status: "error",
          error: "No session context",
          deprecationWarning: DEPRECATION_WARNING,
        });
      }
      if (!opts?.onYield) {
        return jsonResult({
          status: "error",
          error: "Yield not supported in this context",
          deprecationWarning: DEPRECATION_WARNING,
        });
      }
      await opts.onYield(message);
      return jsonResult({ status: "yielded", message, deprecationWarning: DEPRECATION_WARNING });
    },
  };
}
