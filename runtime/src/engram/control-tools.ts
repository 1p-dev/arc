import type { AnyAgentTool } from "../agents/tools/common.js";
import { getEngramCoordinator } from "./coordinator.js";
import { flushEngramFoldNotifications } from "./fold-notify.js";

export type NativeEngramToolContext = {
  agentId?: string;
  sessionKey?: string;
  onYield?: (message: string) => Promise<void> | void;
};

type NativeEngramControlToolDependencies = {
  getCoordinator?: typeof getEngramCoordinator;
  flushFoldNotifications?: (slug: string) => Promise<unknown>;
};

export function engramToolResult(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export function createEngramSleepCheckpointTool(
  context: NativeEngramToolContext,
  dependencies: NativeEngramControlToolDependencies = {},
): AnyAgentTool {
  return {
    name: "memory_system_sleep_checkpoint",
    label: "Checkpoint Memory Space Sleep",
    description:
      "Acknowledge a typed platform health-check turn for the active Engram run. Call this only in direct response to that turn, never proactively at launch or as a progress update. A blocked run must call memory_system_sleep_complete with a complete structured failure instead.",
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
    async execute(_id: string, rawParams: unknown) {
      const params = rawParams as Record<string, unknown>;
      try {
        const message = typeof params.message === "string" && params.message.trim() ? params.message.trim() : undefined;
        const checkpoint = await (dependencies.getCoordinator ?? getEngramCoordinator)().checkpointSleep({
          caller: {
            agentId: context.agentId,
            sessionKey: context.sessionKey,
          },
          ...(message ? { message } : {}),
        });
        return engramToolResult({
          result: checkpoint,
          message:
            checkpoint.status === "recorded"
              ? "Health checkpoint recorded."
              : "No health check is awaiting acknowledgement. Continue the run and call this tool only in direct response to a typed health-check turn.",
        });
      } catch (cause) {
        return engramToolResult({
          error: "checkpoint_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}

export function createEngramSleepCompleteTool(
  context: NativeEngramToolContext,
  dependencies: NativeEngramControlToolDependencies = {},
): AnyAgentTool {
  return {
    name: "memory_system_sleep_complete",
    label: "Complete Memory Space Sleep",
    executionMode: "sequential",
    description:
      "Finish the active sleep run exactly once. The platform derives the Memory Space and verifies real progress. For a blocked run, supply a complete structured failure. A certainly permanent fault confined to this Memory Space disables it; a transient or unknown one pauses only this Memory Space, until several Memory Spaces report the same category and code; every missing, invalid or system-wide classification takes the cautious global safety path.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        summary: {
          type: "object",
          description: "Run summary with processed, remaining, created_files, merged_files, unsorted_files and notes.",
        },
        cleanup_completed: {
          type: "boolean",
          description:
            "When cleanup instructions were injected, report true only if cleanup finished safely; report false if it remains partial or blocked.",
        },
        held_back: {
          type: "array",
          description:
            "Admitted inbox notes moved out of the inbox into held-back/<filename> because they are unsafe to index (for example, vulnerability reproduction details or secrets). Sleep continues for the rest of the Memory Space.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path", "reason"],
            properties: {
              path: {
                type: "string",
                description: "Target-relative path under held-back/, for example held-back/security-review.md.",
              },
              reason: {
                type: "string",
                description: "Concise plain-language reason the note was held back.",
              },
            },
          },
        },
        error: {
          type: "string",
          description:
            "Legacy unclassified blocking failure. Supplying error without a complete structured failure always starts the coordinator's global safety path.",
        },
        failure: {
          type: "object",
          additionalProperties: false,
          required: ["scope", "permanence", "category", "code", "reason", "remediation"],
          properties: {
            scope: {
              type: "string",
              enum: ["memory_space", "system"],
              description: "Use memory_space only when the fault is provably confined to the current target.",
            },
            permanence: {
              type: "string",
              enum: ["permanent", "transient", "unknown"],
              description:
                "Use permanent only when retrying cannot recover without changing the target or its configuration.",
            },
            category: {
              type: "string",
              description: "Stable lowercase category, for example contract or target_access.",
            },
            code: {
              type: "string",
              description: "Stable lowercase machine code, for example memory_contract_invalid.",
            },
            reason: {
              type: "string",
              description: "Exact blocking failure in plain language.",
            },
            remediation: {
              type: "string",
              description: "The concrete operator action needed to make a later run safe.",
            },
          },
        },
      },
    },
    async execute(toolCallId: string, rawParams: unknown) {
      const params = rawParams as Record<string, unknown>;
      try {
        const summary =
          params.summary && typeof params.summary === "object"
            ? (params.summary as Record<string, unknown>)
            : undefined;
        const error = typeof params.error === "string" && params.error.trim() ? params.error.trim() : undefined;
        const failure =
          params.failure && typeof params.failure === "object" && !Array.isArray(params.failure)
            ? params.failure
            : undefined;
        const cleanupCompleted = typeof params.cleanup_completed === "boolean" ? params.cleanup_completed : undefined;
        const heldBack = Array.isArray(params.held_back) ? params.held_back : undefined;
        const completion = await (dependencies.getCoordinator ?? getEngramCoordinator)().completeSleep({
          caller: {
            agentId: context.agentId,
            sessionKey: context.sessionKey,
          },
          toolCallId,
          ...(summary ? { summary } : {}),
          ...(cleanupCompleted !== undefined ? { cleanupCompleted } : {}),
          ...(heldBack !== undefined ? { heldBack } : {}),
          ...(failure ? { failure } : {}),
          ...(error ? { error } : {}),
        });
        if (completion.status === "rejected") {
          return engramToolResult({ error: "completion_rejected", message: completion.message });
        }
        if (completion.status === "retry") {
          return engramToolResult({ result: completion, message: completion.message });
        }
        void (dependencies.flushFoldNotifications ?? flushEngramFoldNotifications)(completion.slug);
        const { cleanupCompleted: returnedCleanupCompleted, ...completionResult } = completion;
        const response = engramToolResult({
          result:
            returnedCleanupCompleted === undefined
              ? completionResult
              : { ...completionResult, cleanup_completed: returnedCleanupCompleted },
          message: completion.message,
        });
        try {
          await context.onYield?.("Engram completion was accepted; waiting for the gateway command to settle.");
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
