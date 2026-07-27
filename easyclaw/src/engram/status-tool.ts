import type { AnyAgentTool } from "../agents/tools/common.js";
import { engramToolResult } from "./control-tools.js";
import { getEngramCoordinator } from "./coordinator.js";

/** Read-only native coordinator diagnostics. Role/tool visibility remains in
 * the general plugin catalogue until EasyClaw owns that catalogue too. */
export function createEngramStatusTool(): AnyAgentTool {
  return {
    name: "engram_status",
    label: "Inspect Engram Status",
    description:
      "Read the Engram coordinator snapshot, including pause and circuit state, queue counts, scheduling and per-Memory-Space sleep faults. This tool cannot clear cooldowns or re-enable Engram.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        memoryLimit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Memory Spaces to return. Defaults to 50; maximum 200.",
        },
        memoryOffset: {
          type: "integer",
          minimum: 0,
          description: "Zero-based Memory Space offset for the next page.",
        },
      },
    },
    async execute(_id = "", rawParams: unknown = {}) {
      const params = rawParams as Record<string, unknown>;
      try {
        const memoryLimit =
          typeof params.memoryLimit === "number" ? Math.trunc(params.memoryLimit) : undefined;
        const memoryOffset =
          typeof params.memoryOffset === "number" ? Math.trunc(params.memoryOffset) : undefined;
        return engramToolResult({
          status: await getEngramCoordinator().snapshot({ memoryLimit, memoryOffset }),
          guidance:
            "If status.memorySpaces.hasMore is true, call again with memoryOffset increased by status.memorySpaces.items.length.",
        });
      } catch (cause) {
        return engramToolResult({
          error: "engram_status_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}
