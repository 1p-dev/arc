import { FoldReindexActionError } from "../fold-runtime/reindex.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
  type FoldRuntimeService,
} from "../fold-runtime/service.js";

type ServiceProvider =
  | FoldRuntimeService
  | (() => FoldRuntimeService | Promise<FoldRuntimeService>);

async function resolveService(provider?: ServiceProvider): Promise<FoldRuntimeService> {
  if (!provider) return getFoldRuntimeService();
  return typeof provider === "function" ? provider() : provider;
}

function result(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error: unknown) {
  if (error instanceof FoldRuntimeServiceError || error instanceof FoldReindexActionError) {
    return result({
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    }, true);
  }
  const safe = sanitiseFoldRuntimeError(error);
  return result({ ok: false, error: safe.code, message: safe.message }, true);
}

/**
 * Operator-only Fold indexing control. Fold remains the final authority for
 * project scope and read/write access.
 */
export function createFoldIndexingTool(serviceProvider?: ServiceProvider) {
  return {
    name: "fold_indexing",
    label: "Control Fold Indexing",
    ownerOnly: true,
    description:
      "Pause or resume background indexing for one search index or all accessible indexes, or queue indexing for one index. Bulk changes require confirm_all. A full re-index analyses every item again, may use provider tokens, and requires confirm_full_reindex. Pause keeps queue position and search access; phase pausing means Fold is still reaching a safe boundary.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "scope"],
      properties: {
        action: {
          type: "string",
          enum: ["pause", "resume", "index", "full_reindex"],
        },
        scope: { type: "string", enum: ["one", "all"] },
        runtime_id: {
          type: "string",
          description: "Opaque runtime_id from fold_status. Required for scope one.",
        },
        until: {
          type: ["string", "null"],
          description: "Pause only. Future RFC 3339 timestamp, or null/omitted for manual resume.",
        },
        confirm_all: {
          type: "boolean",
          description: "Must be true for every scope all mutation.",
        },
        confirm_full_reindex: {
          type: "boolean",
          description: "Must be true after the operator approves re-analysing the full index and its token use.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action =
          raw.action === "pause" ||
          raw.action === "resume" ||
          raw.action === "index" ||
          raw.action === "full_reindex"
            ? raw.action
            : "";
        if (!action) throw new FoldRuntimeServiceError("invalid_action", "Choose pause, resume, index or full_reindex.");
        const scope = raw.scope === "all" ? "all" : raw.scope === "one" ? "one" : "";
        if (!scope) throw new FoldRuntimeServiceError("invalid_scope", "scope must be one or all.");
        const runtimeId = typeof raw.runtime_id === "string" ? raw.runtime_id.trim() : "";
        if (scope === "one" && !runtimeId) {
          throw new FoldRuntimeServiceError("runtime_id_required", "runtime_id is required for scope one.");
        }
        if (scope === "all" && action !== "pause" && action !== "resume") {
          throw new FoldRuntimeServiceError("invalid_bulk_action", "scope all is available only for pause and resume.");
        }
        if (scope === "all" && raw.confirm_all !== true) {
          throw new FoldRuntimeServiceError(
            "confirmation_required",
            "Confirm that every accessible Fold search index should be changed, then retry with confirm_all true.",
          );
        }
        if (
          Object.prototype.hasOwnProperty.call(raw, "until") &&
          raw.until !== null &&
          typeof raw.until !== "string"
        ) {
          throw new FoldRuntimeServiceError("invalid_until", "until must be an RFC 3339 timestamp or null.");
        }

        const service = await resolveService(serviceProvider);
        if (action === "pause") {
          const response = await service.pause({
            ...(scope === "all" ? { all: true } : { runtime_ids: [runtimeId] }),
            ...(Object.prototype.hasOwnProperty.call(raw, "until")
              ? { until: raw.until as string | null }
              : {}),
          });
          return result({
            ok: response.totals.failed === 0 && response.totals.unavailable === 0,
            action,
            scope,
            ...response,
            note:
              "Search and recall still work while indexing is paused. Stop synchronous Fold searches and context requests too if the goal is no further token use.",
          });
        }
        if (action === "resume") {
          const response = await service.resume(
            scope === "all" ? { all: true } : { runtime_ids: [runtimeId] },
          );
          return result({ ok: response.totals.failed === 0, action, scope, ...response });
        }

        const response = await service.reindex({
          runtime_id: runtimeId,
          force: action === "full_reindex",
          confirm_full_reindex: raw.confirm_full_reindex === true,
        });
        return result({ ok: true, action, scope, ...response });
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
