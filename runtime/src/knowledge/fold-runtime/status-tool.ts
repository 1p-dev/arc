import type { FoldIndexHealthJob } from "../fold-client.js";
import { readFoldUnindexedEntry, type FoldUnindexedEntry } from "../fold-unindexed.js";
import {
  FoldRuntimeServiceError,
  getFoldRuntimeService,
  sanitiseFoldRuntimeError,
  type FoldRuntimeItem,
  type FoldRuntimeService,
} from "./service.js";

/** Files listed in the tool reply before it says "+N more". */
const FOLD_STATUS_TOOL_FILE_CAP = 20;

/**
 * The ceiling on a `scope: "all"` reply, in characters.
 *
 * Measured on mai (2026-09-12): ONE `fold_status {scope:"all"}` call on an
 * 88-source instance returned ~138,000 tokens, and because a tool result joins
 * the cached prefix it cost $5.37 of cache write in a single $5.92 turn. The
 * dump was the whole inventory (associations included), a full health payload
 * per project and the per-file unindexed detail for each. None of that is what
 * "which of my indexes are in trouble" needs.
 *
 * So `all` is a LISTING -- one line per index -- and `one` is the detail. This
 * cap is the backstop for an instance with thousands of sources: the listing is
 * truncated and the reply says how many it did not name.
 */
export const FOLD_STATUS_ALL_REPLY_CHAR_CAP = 12_000;

/**
 * The budget the lines themselves may take.
 *
 * The envelope (totals, the note, the JSON scaffolding) is the difference, and
 * the per-line allowance below adds the quotes, comma, newline and two-space
 * indent `JSON.stringify(value, null, 2)` puts around each one.
 */
const FOLD_STATUS_ALL_LISTING_CHAR_BUDGET = 11_000;
const FOLD_STATUS_ALL_LINE_OVERHEAD = 12;

/** `available`, `available (stale_binding)`, `unavailable (project_missing)`. */
function availabilityWord(item: FoldRuntimeItem): string {
  const state = item.available ? "available" : "unavailable";
  return item.reason ? `${state} (${item.reason})` : state;
}

/**
 * One index on one line: what it is, whether it answers, and whether anything
 * about it needs doing.
 *
 * Pipe-separated rather than an object per row because the row is read, not
 * parsed: the runtime_id is the only field an agent feeds back into a tool, and
 * a JSON object per index costs about half again as much for the same words.
 */
export function foldStatusListingLine(item: FoldRuntimeItem, block: FoldUnindexedEntry["block"] | null): string {
  const parts = [item.runtime_id, item.project.name, availabilityWord(item)];
  if (!block) {
    // Not "healthy": the sweep has not read this index yet, and the two are
    // different answers.
    parts.push("not checked yet");
    return parts.join(" | ");
  }
  parts.push(block.verdict ?? "no verdict");
  if (block.actionable > 0) {
    parts.push(`${block.actionable} actionable`);
  }
  if (block.retrying > 0) {
    parts.push(`${block.retrying} retrying`);
  }
  return parts.join(" | ");
}

/** The lines that fit, and how many were left out. */
export function capFoldStatusListing(
  lines: readonly string[],
  budget = FOLD_STATUS_ALL_LISTING_CHAR_BUDGET,
): { listed: string[]; more: number } {
  const listed: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + FOLD_STATUS_ALL_LINE_OVERHEAD;
    if (used + cost > budget) {
      break;
    }
    listed.push(line);
    used += cost;
  }
  return { listed, more: lines.length - listed.length };
}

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
  unreadable:
    "Fold could not open or read this file (check file permissions). Settled until the file or its permissions change.",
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
 * Read Fold health and optional rolling usage through Player One's deduplicated
 * runtime inventory. Default health already includes the selected indexing
 * job's durable token total.
 */
export function createFoldStatusTool(serviceProvider?: ServiceProvider) {
  return {
    name: "fold_status",
    label: "Fold Status",
    description:
      "Check one Fold search index or every accessible index Arc knows about. scope all is a LISTING: one line per index (runtime_id, name, whether it answers, its verdict, and how many files need a person or are being retried) plus the totals, capped, with no health payload and no file lists. scope one is the DETAIL for a single runtime_id: indexed counts, health, pause state, queued changes, the current indexing run's actual token total, and the files Fold could not index with the reason for each, splitting the ones Fold is retrying by itself from the ones that need a person. Call all first, then one for the index you care about. Set include_usage for separate 24-hour, 7-day or explicit half-open range usage. Unknown Fold states are preserved safely; endpoints, credentials, providers and raw errors are never returned.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["scope"],
      properties: {
        scope: {
          type: "string",
          enum: ["one", "all"],
          description: "all: one line per index plus totals. one: the full detail for a single runtime_id.",
        },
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
        const rawRange = raw.range;
        if (rawRange !== undefined && rawRange !== "24h" && rawRange !== "7d") {
          throw new FoldRuntimeServiceError("invalid_range", "range must be 24h or 7d.");
        }
        const range: "24h" | "7d" | undefined = rawRange;
        const service = await resolveService(serviceProvider);
        const inventory = await service.list();
        const ids = scope === "one" ? [runtimeId] : undefined;
        const usageQuery = {
          runtime_ids: ids,
          ...(range ? { range } : {}),
          ...(typeof raw.from === "string" ? { from: raw.from } : {}),
          ...(typeof raw.until === "string" ? { until: raw.until } : {}),
        };

        if (scope === "all") {
          // No health fan-out here. Health is three Fold calls per project, and
          // its payload is most of what made one call on mai's 88 sources a
          // 138,000-token tool result. The listing answers from the inventory
          // and the sweep's cache and reads nothing from Fold.
          const rows = inventory.items.map((item) => ({
            item,
            block: readFoldUnindexedEntry(item.runtime_id)?.block ?? null,
          }));
          const { listed, more } = capFoldStatusListing(rows.map((row) => foldStatusListingLine(row.item, row.block)));
          const checked = rows.filter((row) => row.block !== null);
          const usage = raw.include_usage === true ? await service.usage(usageQuery) : undefined;
          return result({
            ok: true,
            scope,
            configured: inventory.configured,
            indexes: listed,
            ...(more > 0 ? { more_sources: more } : {}),
            totals: {
              sources: inventory.total,
              available: inventory.items.filter((item) => item.available).length,
              unavailable: inventory.items.filter((item) => !item.available).length,
              not_checked: rows.length - checked.length,
              with_actionable_files: checked.filter((row) => (row.block?.actionable ?? 0) > 0).length,
              actionable_files: checked.reduce((total, row) => total + (row.block?.actionable ?? 0), 0),
              retrying_files: checked.reduce((total, row) => total + (row.block?.retrying ?? 0), 0),
            },
            // The aggregate only: 87 per-index usage rows would rebuild the
            // dump this listing exists to stop.
            ...(usage ? { usage: usage.aggregate } : {}),
            detail:
              'One line per index: runtime_id | name | availability | verdict, then "N actionable" (files needing a person) and "N retrying" (files Fold is retrying) only when either count is above zero; "not checked yet" until the first sweep. ' +
              "Call fold_status with scope one and a runtime_id for that index's health, jobs and unindexed file list.",
          });
        }

        const health = await service.health(ids);
        const usage = raw.include_usage === true ? await service.usage(usageQuery) : undefined;
        const indexes = inventory.items.filter((item) => item.runtime_id === runtimeId);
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
