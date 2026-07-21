import type { AnyAgentTool } from "../agents/tools/common.js";
import { getEngramCoordinator } from "./coordinator.js";

export type NativeEngramToolContext = {
  agentId?: string;
  sessionKey?: string;
  onYield?: (message: string) => Promise<void> | void;
};

export function engramToolResult(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export function createEngramSleepCheckpointTool(
  context: NativeEngramToolContext,
): AnyAgentTool {
  return {
    name: "memory_system_sleep_checkpoint",
    label: "Checkpoint Memory Space Sleep",
    description:
      "Acknowledge a platform health check for the active Engram run. Call this only when work can continue safely. A blocked run must call memory_system_sleep_complete with error instead.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        message: {
          type: "string",
          description: "Optional concise description of the work currently in progress.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const message =
          typeof params.message === "string" && params.message.trim()
            ? params.message.trim()
            : undefined;
        const checkpoint = await getEngramCoordinator().checkpointSleep({
          caller: {
            agentId: context.agentId,
            sessionKey: context.sessionKey,
          },
          ...(message ? { message } : {}),
        });
        return engramToolResult({ result: checkpoint, message: "Health checkpoint recorded." });
      } catch (cause) {
        return engramToolResult({
          error: "checkpoint_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}

export function createEngramSleepCompleteTool(context: NativeEngramToolContext): AnyAgentTool {
  return {
    name: "memory_system_sleep_complete",
    label: "Complete Memory Space Sleep",
    description:
      "Finish the active sleep run exactly once. The platform derives the Memory Space and verifies real progress. Supply error with the exact blocking failure so the coordinator can apply its cooldown policy.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        summary: {
          type: "object",
          description:
            "Run summary with processed, remaining, created_files, merged_files, unsorted_files and notes.",
        },
        error: {
          type: "string",
          description:
            "Exact blocking failure. Supplying this faults the run and starts the coordinator's global cooldown policy.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const summary =
          params.summary && typeof params.summary === "object"
            ? (params.summary as Record<string, unknown>)
            : undefined;
        const error =
          typeof params.error === "string" && params.error.trim() ? params.error.trim() : undefined;
        const completion = await getEngramCoordinator().completeSleep({
          caller: {
            agentId: context.agentId,
            sessionKey: context.sessionKey,
          },
          ...(summary ? { summary } : {}),
          ...(error ? { error } : {}),
        });
        if (completion.status === "rejected") {
          return engramToolResult({ error: "completion_rejected", message: completion.message });
        }
        const response = engramToolResult({ result: completion, message: completion.message });
        try {
          await context.onYield?.(
            "Engram completion was accepted; waiting for the gateway command to settle.",
          );
        } catch {
          // The coordinator retains the active slot and its health checks fail
          // closed if the model loop cannot be stopped and settled normally.
        }
        return response;
      } catch (cause) {
        return engramToolResult({
          error: "complete_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}
