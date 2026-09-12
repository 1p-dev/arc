import type { FoldIndexHealthJob } from "../fold-client.js";
import { readFoldUnindexedEntry, type FoldUnindexedEntry } from "../fold-unindexed.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
  type FoldRuntimeService,
} from "./service.js";

/** Files listed in the tool reply before it says "+N more". */
const FOLD_STATUS_TOOL_FILE_CAP = 20;

/** One line per reason, only for reasons that appear. An unknown reason prints as itself. */
const FOLD_UNINDEXED_REASON_LEGEND: Record<string, string> = {
  file_too_large:
    'Over Fold\'s size limit. Split it into smaller files, or exclude it. A chunk count worked out from the byte size is a FLOOR, so quote it as "at least N chunks".',
  binary_file: "Not text. Nothing to index; exclude it if it is noise.",
  tiny_file: "Too small to produce a chunk. Harmless.",
  no_chunks: "No indexable sections were produced. Harmless.",
  index_failed: "Indexing this file failed. Fold retries it on its own unless the entry says otherwise.",
  summary_failed: "The summariser call failed. Retry it.",
  embedding_failed: "The embedding call failed. Retry it once the provider is healthy.",
  excluded_by_pattern: "An exclude pattern matched it. Deliberate.",
};

/**
 * One job in a line an agent can read, with no error text in it.
 *
 * Fold's issue #47 keeps raw failure text off the health report, and a
 * completed job carrying failures is the normal signal for per-file failures
 * from 0.5.58 rather than an incident. So the status and the counts are the
 * whole of what this says, and the files behind it are the list above.
 */
function jobLine(job: FoldIndexHealthJob | null): string | null {
  if (!job?.status) {
    return null;
  }
  const counts = job.failed !== null && job.failed > 0 ? `, ${job.failed} file(s) failed` : "";
  return `${job.status}${job.at ? ` at ${job.at}` : ""}${counts}`;
}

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
    ...(file.failure_stage ? { failure_stage: file.failure_stage } : {}),
    // Said only when it changes what the agent should do. A transient file is
    // already in hand; a client-origin file was never sent, so splitting or
    // excluding it is OUR job and not something to ask Fold about.
    ...(file.transient ? { retrying: true } : {}),
    ...(file.origin === "client" ? { origin: "client", note: "not sent by this instance" } : {}),
    ...(file.last_attempt ? { last_attempt: file.last_attempt } : {}),
  }));
  const listed = block.filesTotal ?? block.files.length;
  const legend: Record<string, string> = {};
  for (const reason of new Set([...block.files.map((file) => file.reason), ...Object.keys(block.byReason)])) {
    legend[reason] =
      FOLD_UNINDEXED_REASON_LEGEND[reason] ??
      // Fold owns this vocabulary and adds to it. An unknown reason is printed
      // as itself rather than flattened into "other", because the word is the
      // only thing that tells anyone what to do next.
      `Fold reported "${reason}" and this build has not been taught it. Fold counts an unknown reason as a deliberate skip.`;
  }
  return {
    summary: block.summary,
    seen: block.seen,
    indexed: block.indexed,
    skipped: block.skipped,
    failed: block.failed,
    ...(block.retryingSummary ? { retrying_summary: block.retryingSummary } : {}),
    /** Files a person or an agent can do something about; benign skips and retries are excluded. */
    actionable: block.actionable,
    /** Files Fold picks up again by itself on the next pass. Nothing to do. */
    retrying: block.retrying,
    ...(block.notSent > 0 ? { not_sent: block.notSent } : {}),
    by_reason: block.byReason,
    ...(Object.keys(block.byStage).length > 0 ? { failed_by_stage: block.byStage } : {}),
    unaccounted: block.unaccounted,
    files,
    ...(listed > files.length ? { more: listed - files.length } : {}),
    ...(Object.keys(legend).length > 0 ? { reason_legend: legend } : {}),
    ...(jobLine(block.lastIndexJob) ? { last_index_job: jobLine(block.lastIndexJob) } : {}),
    ...(jobLine(block.lastReindexJob) ? { last_reindex_job: jobLine(block.lastReindexJob) } : {}),
    ...(block.healHistory.length > 0 ? { heal_runs: block.healHistory.length } : {}),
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
      "Check one Fold search index or every accessible index Easy knows about. Returns indexed counts, health, pause state, queued changes, the current indexing run's actual token total, and the files Fold could not index with the reason for each, splitting the ones Fold is retrying by itself from the ones that need a person. Set include_usage for separate 24-hour, 7-day or explicit half-open range usage. Unknown Fold states are preserved safely; endpoints, credentials, providers and raw errors are never returned.",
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
          .filter(
            (item): item is NonNullable<typeof item> => item !== null && (item.actionable > 0 || item.retrying > 0),
          );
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
