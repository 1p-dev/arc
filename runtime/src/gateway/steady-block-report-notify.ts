import path from "node:path";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { findSessionEntriesByLabel, type SessionEntry } from "../config/sessions.js";
import type { SteadyReportNotice } from "../infra/steady-block-profiler.js";
import type { JournalWaitKind } from "../journal/fields.js";
import { appendJournalEntry, type JournalAppendResult } from "../journal/service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { resolveGatewaySessionStoreTargets } from "./session-utils.js";
import { canonicalizeSessionKeyForAgent, loadSessionEntry } from "./session-utils.lookup.js";

/**
 * Gateway-side handler called after `infra/steady-block-profiler.ts` writes a
 * private steady-block report (`arc-arc` open-work-surfaces plan, slice S4).
 *
 * 1. Wakes every open `report:steady-block` wait via `wakeWaiters` with ONLY
 *    the file's basename, byte size and block count (never a directory path or
 *    frame label; reading the file stays a host-side act).
 * 2. When no subscriber matched (`matched === 0`) and `diagnostics.reportOwner`
 *    is set (session key or unique label, resolved via indexed point lookups in
 *    `sessions.db` -- never a full-store scan), writes one visible `waiting`
 *    journal status entry as that owner under `diagnostics:steady-block:<date>`
 *    with `waitsOn` unset so S2's run-end check catches it on the owner's next
 *    run end.
 * 3. When neither a subscriber nor a configured live owner exists, does nothing
 *    beyond the pointer line `writeReport` already wrote to the gateway log.
 */

export const STEADY_BLOCK_REPORT_REF = "steady-block" as const;

export const STEADY_BLOCK_REPORT_HEADLINE = "Steady-block diagnostic report ready";

/** Exact `wakeWaiters` contract agreed with slice S3 (`gateway/wait-wakes.ts`). */
export type ReportWakeWaitersParams = {
  kind: JournalWaitKind;
  ref: string;
  text: string;
  data?: Record<string, unknown>;
  project?: string | null;
  excludeSessionKey?: string;
  maxAgeMs?: number;
};

export type ReportWakeWaitersResult = { matched: number; woken: number };

export type SteadyBlockReportNotifyResult =
  | {
      outcome: "woken";
      matched: number;
      woken: number;
      fileName: string;
      bytes: number;
      blocks: number;
    }
  | {
      outcome: "owner-journaled";
      ownerSessionKey: string;
      taskId: string;
      entryId: number;
      fileName: string;
      bytes: number;
      blocks: number;
    }
  | {
      outcome: "log-only" | "owner-not-found" | "owner-journal-failed";
      fileName: string;
      bytes: number;
      blocks: number;
    };

export type OwnerLookupMatch = {
  agentId: string;
  sessionKey: string;
  entry: Pick<SessionEntry, "sessionId" | "updatedAt">;
};

export type SteadyBlockReportNotifyDeps = {
  wakeWaiters: (params: ReportWakeWaitersParams) => Promise<ReportWakeWaitersResult>;
  readConfig: () => PlayerOneConfig;
  loadSessionByKey: (sessionKey: string) => {
    canonicalKey: string;
    entry?: Pick<SessionEntry, "sessionId" | "updatedAt">;
  };
  findSessionsByLabel: (cfg: PlayerOneConfig, label: string) => OwnerLookupMatch[];
  isTrashed: (sessionKey: string, sessionId: string) => boolean;
  appendJournalEntry: (params: {
    sessionKey: string;
    raw: Record<string, unknown>;
    idemKey: string | null;
  }) => Promise<JournalAppendResult>;
};

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/steady-block-report"), "steady-block-report");
  return taggedLog;
}

/** Strictly the file's basename (no POSIX or Windows path segments). */
export function sanitizeReportFileName(raw: string): string {
  const trimmed = raw.trim();
  const base = path.posix.basename(trimmed.replace(/\\/g, "/"));
  return base && base !== "." && base !== ".." ? base : "steady-blocks-report.txt";
}

/**
 * Pointer text carried by subscriber wakes and owner fallback journal entries.
 * Carries file name, byte size and block count only -- never a path segment
 * beyond the file name and never a frame label.
 */
export function formatSteadyBlockReportPointer(
  notice: Pick<SteadyReportNotice, "fileName" | "bytes" | "blocks">,
): string {
  const fileName = sanitizeReportFileName(notice.fileName);
  const bytes = Number.isFinite(notice.bytes) ? Math.max(0, Math.trunc(notice.bytes)) : 0;
  const blocks = Number.isFinite(notice.blocks) ? Math.max(0, Math.trunc(notice.blocks)) : 0;
  return `Steady-block CPU report written privately: ${fileName}, ${bytes} bytes, ${blocks} block(s). Read the private diagnostics file on the host.`;
}

/** UTC date-keyed task id for the owner fallback journal entry (`diagnostics:steady-block:YYYY-MM-DD`). */
export function steadyBlockFallbackTaskId(atMs: number): string {
  const date = new Date(atMs).toISOString().slice(0, 10);
  return `diagnostics:steady-block:${date}`;
}

/**
 * Resolve `diagnostics.reportOwner` (either a session key or a unique session
 * label) to its canonical live session key using indexed point queries only.
 * Returns `null` when empty, missing, trashed or ambiguous.
 */
export function resolveReportOwnerSessionKey(
  rawOwner: string | undefined,
  cfg: PlayerOneConfig,
  deps: Pick<SteadyBlockReportNotifyDeps, "loadSessionByKey" | "findSessionsByLabel" | "isTrashed">,
): string | null {
  const owner = typeof rawOwner === "string" ? rawOwner.trim() : "";
  if (!owner) {
    return null;
  }

  // 1. Direct session key lookup (single primary-key point query).
  const byKey = deps.loadSessionByKey(owner);
  if (byKey.entry) {
    const trashed = byKey.entry.sessionId ? deps.isTrashed(byKey.canonicalKey, byKey.entry.sessionId) : false;
    return trashed ? null : byKey.canonicalKey;
  }

  // 2. Indexed `$.label` lookup across session store targets (never a full-store scan).
  const matches = deps.findSessionsByLabel(cfg, owner);
  if (matches.length === 0) {
    return null;
  }

  const byCanonical = new Map<string, Pick<SessionEntry, "sessionId" | "updatedAt">>();
  for (const match of matches) {
    const canonicalKey = canonicalizeSessionKeyForAgent(match.agentId, match.sessionKey);
    const existing = byCanonical.get(canonicalKey);
    if (!existing || (existing.updatedAt ?? 0) <= (match.entry.updatedAt ?? 0)) {
      byCanonical.set(canonicalKey, match.entry);
    }
  }

  const liveKeys: string[] = [];
  for (const [canonicalKey, entry] of byCanonical) {
    const trashed = entry.sessionId ? deps.isTrashed(canonicalKey, entry.sessionId) : false;
    if (!trashed) {
      liveKeys.push(canonicalKey);
    }
  }

  return liveKeys.length === 1 ? (liveKeys[0] ?? null) : null;
}

export function defaultSteadyBlockReportNotifyDeps(): SteadyBlockReportNotifyDeps {
  return {
    // Replaced with S3's `wakeWaiters` (`./wait-wakes.js`) once stacked onto `arc/ows-s3-wait-wakes`.
    wakeWaiters: async () => ({ matched: 0, woken: 0 }),
    readConfig: loadConfig,
    loadSessionByKey: (sessionKey) => {
      const loaded = loadSessionEntry(sessionKey);
      return { canonicalKey: loaded.canonicalKey, ...(loaded.entry ? { entry: loaded.entry } : {}) };
    },
    findSessionsByLabel: (cfg, label) => findSessionEntriesByLabel(resolveGatewaySessionStoreTargets(cfg), label),
    isTrashed: isChatGenerationTrashed,
    appendJournalEntry: (params) => appendJournalEntry(params),
  };
}

/**
 * Handle a newly written steady-block report: wake open `report:steady-block`
 * subscribers, or fall back to one visible `waiting` journal entry written as
 * `diagnostics.reportOwner`, or do nothing beyond the log line. Never throws.
 */
export async function notifySteadyBlockReport(
  notice: SteadyReportNotice,
  deps: SteadyBlockReportNotifyDeps = defaultSteadyBlockReportNotifyDeps(),
): Promise<SteadyBlockReportNotifyResult> {
  const fileName = sanitizeReportFileName(notice.fileName);
  const bytes = Number.isFinite(notice.bytes) ? Math.max(0, Math.trunc(notice.bytes)) : 0;
  const blocks = Number.isFinite(notice.blocks) ? Math.max(0, Math.trunc(notice.blocks)) : 0;
  const pointerText = formatSteadyBlockReportPointer({ fileName, bytes, blocks });

  const wake = await deps.wakeWaiters({
    kind: "report",
    ref: STEADY_BLOCK_REPORT_REF,
    text: pointerText,
    data: {
      report: STEADY_BLOCK_REPORT_REF,
      fileName,
      bytes,
      blocks,
    },
  });

  if (wake.matched > 0) {
    return { outcome: "woken", matched: wake.matched, woken: wake.woken, fileName, bytes, blocks };
  }

  const cfg = deps.readConfig();
  const rawOwner = cfg.diagnostics?.reportOwner?.trim();
  if (!rawOwner) {
    return { outcome: "log-only", fileName, bytes, blocks };
  }

  const ownerSessionKey = resolveReportOwnerSessionKey(rawOwner, cfg, deps);
  if (!ownerSessionKey) {
    log().warn(
      { evt: "steady-block-report-owner-unresolved", fileName },
      "diagnostics.reportOwner resolved to no single live session; leaving report as log pointer only",
    );
    return { outcome: "owner-not-found", fileName, bytes, blocks };
  }

  const taskId = steadyBlockFallbackTaskId(notice.atMs);
  const written = await deps.appendJournalEntry({
    sessionKey: ownerSessionKey,
    idemKey: `diagnostics:steady-block:${fileName}`,
    raw: {
      kind: "status",
      scale: "task",
      urgency: "notable",
      status: "waiting",
      taskId,
      headline: STEADY_BLOCK_REPORT_HEADLINE,
      note: pointerText,
    },
  });

  if (!written.ok) {
    log().warn(
      { evt: "steady-block-report-owner-journal-failed", fileName, code: written.code },
      "could not write fallback steady-block report journal entry for diagnostics.reportOwner",
    );
    return { outcome: "owner-journal-failed", fileName, bytes, blocks };
  }

  return {
    outcome: "owner-journaled",
    ownerSessionKey,
    taskId,
    entryId: written.id,
    fileName,
    bytes,
    blocks,
  };
}
