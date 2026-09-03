import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
  type FoldRuntimeService,
} from "./service.js";

type ServiceProvider = FoldRuntimeService | (() => FoldRuntimeService | Promise<FoldRuntimeService>);

async function resolveService(provider?: ServiceProvider): Promise<FoldRuntimeService> {
  if (!provider) {
    return getFoldRuntimeService();
  }
  return typeof provider === "function" ? provider() : provider;
}

function result(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error: unknown) {
  if (error instanceof FoldRuntimeServiceError) {
    return result(
      {
        ok: false,
        error: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      true,
    );
  }
  const safe = sanitiseFoldRuntimeError(error);
  return result({ ok: false, error: safe.code, message: safe.message }, true);
}

/**
 * Read Fold health and optional rolling usage through Easy's deduplicated
 * runtime inventory. Default health already includes the selected indexing
 * job's durable token total.
 */
export function createFoldStatusTool(serviceProvider?: ServiceProvider) {
  return {
    name: "fold_status",
    label: "Fold Status",
    description:
      "Check one Fold search index or every accessible index Easy knows about. Returns indexed counts, health, pause state, queued changes and the current indexing run's actual token total. Set include_usage for separate 24-hour, 7-day or explicit half-open range usage. Unknown Fold states are preserved safely; endpoints, credentials, providers and raw errors are never returned.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["scope"],
      properties: {
        scope: { type: "string", enum: ["one", "all"] },
        runtime_id: {
          type: "string",
          description: "Opaque runtime_id from fold_status(scope=all). Required for scope one.",
        },
        include_usage: { type: "boolean", default: false },
        range: { type: "string", enum: ["24h", "7d"] },
        from: {
          type: "string",
          description: "Optional RFC 3339 lower bound. Requires until and cannot be combined with range.",
        },
        until: {
          type: "string",
          description: "Optional RFC 3339 exclusive upper bound. Requires from and cannot be combined with range.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const scope = raw.scope === "all" ? "all" : raw.scope === "one" ? "one" : "";
        if (!scope) {
          throw new FoldRuntimeServiceError("invalid_scope", "scope must be one or all.");
        }
        const runtimeId = typeof raw.runtime_id === "string" ? raw.runtime_id.trim() : "";
        if (scope === "one" && !runtimeId) {
          throw new FoldRuntimeServiceError("runtime_id_required", "runtime_id is required for scope one.");
        }
        const range = raw.range;
        if (range !== undefined && range !== "24h" && range !== "7d") {
          throw new FoldRuntimeServiceError("invalid_range", "range must be 24h or 7d.");
        }
        const service = await resolveService(serviceProvider);
        const inventory = await service.list();
        const ids = scope === "one" ? [runtimeId] : undefined;
        const health = await service.health(ids);
        const usage =
          raw.include_usage === true
            ? await service.usage({
                runtime_ids: ids,
                ...(range ? { range } : {}),
                ...(typeof raw.from === "string" ? { from: raw.from } : {}),
                ...(typeof raw.until === "string" ? { until: raw.until } : {}),
              })
            : undefined;
        return result({
          ok: true,
          scope,
          indexes: scope === "one" ? inventory.items.filter((item) => item.runtime_id === runtimeId) : inventory.items,
          health,
          ...(usage ? { usage } : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
