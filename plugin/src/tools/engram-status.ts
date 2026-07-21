import { getEngramCoordinatorStatus } from "openclaw/plugin-sdk/engram";

function result(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

/** Read-only coordinator diagnostics for ordinary agents and heal flows. */
export function createEngramStatusTool() {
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
    async execute(_id = "", params: Record<string, unknown> = {}) {
      try {
        const memoryLimit =
          typeof params.memoryLimit === "number" ? Math.trunc(params.memoryLimit) : undefined;
        const memoryOffset =
          typeof params.memoryOffset === "number" ? Math.trunc(params.memoryOffset) : undefined;
        return result({
          status: await getEngramCoordinatorStatus({ memoryLimit, memoryOffset }),
          guidance:
            "If status.memorySpaces.hasMore is true, call again with memoryOffset increased by status.memorySpaces.items.length.",
        });
      } catch (cause) {
        return result({
          error: "engram_status_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}
