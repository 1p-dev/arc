import { readFoldUnindexedEntry, type FoldUnindexedEntry } from "../fold-unindexed.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
  type FoldRuntimeService,
} from "./service.js";

/** Files listed in the tool reply before it says "+N more". */
const FOLD_STATUS_TOOL_FILE_CAP = 20;

/** One line per reason, only for reasons that appear. */
const FOLD_UNINDEXED_REASON_LEGEND: Record<string, string> = {
  file_too_large: "Over Fold's size limit. Split it into smaller files, or exclude it.",
  binary_file: "Not text. Nothing to index; exclude it if it is noise.",
  tiny_file: "Too small to produce a chunk. Harmless.",
  no_chunks: "No indexable sections were produced. Harmless.",
  summary_failed: "The summariser call failed. Retry it.",
  embedding_failed: "The embedding call failed. Retry it once the provider is healthy.",
  excluded_by_pattern: "An exclude pattern matched it. Deliberate.",
};

/**
 * What an agent needs to act on an index's unindexed files, and nothing more.
 *
 * Compact on purpose: the counts always, the file list capped, and a legend
 * naming only the reasons actually present. An agent deciding whether to split
 * a 40 MB export, exclude a raw dump or just retry needs the reason and the
 * size; it does not need every path, and a reply that carries 700 of them is a
 * reply nobody can read.
 */
function unindexedToolBlock(entry: FoldUnindexedEntry | null) {
  if (!entry) {
    return null;
  }
  const block = entry.block;
  const files = block.files.slice(0, FOLD_STATUS_TOOL_FILE_CAP).map((file) => ({
    path: file.path,
    ...(file.size !== null ? { size: file.size } : {}),
    reason: file.reason,
    ...(file.last_attempt ? { last_attempt: file.last_attempt } : {}),
  }));
  const listed = block.filesTotal ?? block.files.length;
  const legend: Record<string, string> = {};
  for (const reason of new Set([...block.files.map((file) => file.reason), ...Object.keys(block.byReason)])) {
    legend[reason] = FOLD_UNINDEXED_REASON_LEGEND[reason] ?? "Fold did not explain this reason.";
  }
  return {
    summary: block.summary,
    seen: block.seen,
    indexed: block.indexed,
    skipped: block.skipped,
    failed: block.failed,
    /** Files a person or an agent can do something about; benign skips are excluded. */
    actionable: block.actionable,
    by_reason: block.byReason,
    unaccounted: block.unaccounted,
    files,
    ...(listed > files.length ? { more: listed - files.length } : {}),
    ...(Object.keys(legend).length > 0 ? { reason_legend: legend } : {}),
    verdict: block.verdict,
    checked_at: block.checkedAt,
    // Say where the numbers came from, so an agent does not read an empty file
    // list as "Fold has nothing to list" on a server that cannot list.
    detail:
      block.source === "health_report"
        ? "Fold reported the file list."
        : "This Fold does not report a file list yet; the counts come from its stats and status.",
    ...(block.retryQueued ? { retry_queued: block.retryQueued } : {}),
  };
}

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
      "Check one Fold search index or every accessible index Easy knows about. Returns indexed counts, health, pause state, queued changes, the current indexing run's actual token total, and the files Fold could not index with the reason for each. Set include_usage for separate 24-hour, 7-day or explicit half-open range usage. Unknown Fold states are preserved safely; endpoints, credentials, providers and raw errors are never returned.",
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
        const indexes =
          scope === "one" ? inventory.items.filter((item) => item.runtime_id === runtimeId) : inventory.items;
        // Straight from the sweep's cache. The tool never triggers a Fold read
        // for this, so an agent calling it in a loop cannot flood the sidecar.
        const unindexed = indexes
          .map((item) => {
            const shaped = unindexedToolBlock(readFoldUnindexedEntry(item.runtime_id));
            return shaped ? { runtime_id: item.runtime_id, project: item.project, ...shaped } : null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null && item.actionable > 0);
        return result({
          ok: true,
          scope,
          indexes,
          health,
          ...(unindexed.length > 0 ? { unindexed } : {}),
          ...(usage ? { usage } : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
