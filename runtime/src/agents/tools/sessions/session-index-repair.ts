/**
 * oc_session_index_repair, in-process repair for chat-catalogue sessionId drift.
 *
 * Why this exists:
 * - On k8s tenants `PLAYER_ONE_GATEWAY_LISTEN_URL` is the public ingress URL.
 *   The earlier WS-based recovery tools (`oc_sessions_recover_all` & co.)
 *   honoured that env var, so they tried to open a WebSocket through
 *   Cloudflare and failed at the 101 upgrade.
 * - The plugin runs in the SAME process as the runtime, so it has no
 *   business going through WebSockets in the first place. The runtime-owned
 *   catalogue primitives and a `loadSessionStore()` read are sufficient.
 *
 * What this tool does (and does NOT do):
 * - Reads the authoritative runtime session store in `sessions.db` via
 *   `loadSessionStore()` and the runtime-owned `session_index` in `1p.db`.
 * - Compares: rows where `session_index.sessionId` is empty/null BUT
 *   the runtime session store has a non-empty sessionId AND the JSONL exists on
 *   disk -- these are Class 3 drift entries that the lifecycle hook
 *   failed to populate. Sets `sessionId` on those rows.
 * - **Never** reads or writes the legacy orchestration DB copy. That copy is
 *   retained only as rollback evidence after catalogue migration.
 * - **Never** writes the runtime session store or transcript JSONLs.
 * - **Never** creates a row in `session_index`. Only updates the
 *   sessionId of rows that already exist.
 * - **Never** writes anything unless `apply: true`. Dry-run is the
 *   default.
 *
 * A missing transcript is a non-repairable, already-absent candidate. A probe
 * failure is uncertainty and blocks apply. Safety: hard cap of 5000 proposed
 * fixes per call; default 200.
 *
 * This tool replaces the WS-based `oc_sessions_recover_all` for the
 * specific case it was originally written to solve (Class 3 + Class 4c
 * matched orphans where session_index has lost the sessionId). For
 * orphan adoption (session store entry missing entirely), or
 * archive-restoration, the existing `oc_sessions_adopt` /
 * `oc_sessions_restore_from_archive` tools still apply -- once the
 * loopback URL bug in their `withGateway()` is fixed.
 *
 * TEMPORARY marker not used here: this tool is intended to be
 * permanent. Once the v0.2.15 procedure is updated to call it, the
 * temp WS tools can be retired.
 */

import * as fs from "fs";
import * as path from "path";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import {
  sessionIndexList,
  sessionIndexRepairSessionIds,
  type SessionIndexSessionIdRepairEntry,
} from "../../../chat-catalog/session-index.js";
import { emitSessionIndexUpdated } from "../../../infra/domain-events/publishers.js";
import { loadSessionStore, parseAgentIdFromKey } from "../../../sessions/session-files.js";
import { openTranscriptSync } from "../../../sessions/transcript-file.js";

const DEFAULT_MAX_FIXES = 200;
const HARD_CEILING_MAX_FIXES = 5000;

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

interface ProposedFix {
  sessionKey: string;
  currentSessionId: string; // always "" for class-3 candidates
  newSessionId: string;
  jsonlPath: string;
  agentId: string;
  messageCount: number;
  title: string | null | undefined;
  createdAt: string;
}

interface SkipEntry {
  sessionKey: string;
  reason: string;
  detail?: string;
}

interface TranscriptProbeError {
  sessionKey: string;
  path: string;
  code: string | null;
  message: string;
}

function probeTranscript(
  pathname: string,
  expectedSessionId: string,
): { state: "present" } | { state: "absent" } | { state: "error"; code: string | null; message: string } {
  try {
    const stat = fs.statSync(pathname);
    if (!stat.isFile()) {
      return { state: "error", code: null, message: "Transcript path is not a regular file." };
    }
    const fd = openTranscriptSync(pathname);
    try {
      const buffer = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]?.trim();
      const header = firstLine ? (JSON.parse(firstLine) as { type?: unknown; id?: unknown }) : null;
      if (header?.type !== "session" || header.id !== expectedSessionId) {
        return {
          state: "error",
          code: "HEADER_MISMATCH",
          message: `Transcript header does not identify generation ${expectedSessionId}.`,
        };
      }
    } finally {
      fs.closeSync(fd);
    }
    return { state: "present" };
  } catch (error) {
    const candidate = error as NodeJS.ErrnoException;
    if (candidate?.code === "ENOENT") {
      return { state: "absent" };
    }
    return {
      state: "error",
      code: candidate?.code ?? null,
      message: candidate instanceof Error ? candidate.message : String(error),
    };
  }
}

/** Tests only: the transcript probe, so a link in a transcript's place can be shown refused (#169). */
export const __testing = { probeTranscript };

export function createSessionIndexRepairTool() {
  return {
    name: "oc_session_index_repair",
    label: "Repair session_index drift (in-process, dry-run by default)",
    description:
      "Reconciles the runtime-owned chat catalogue in `1p.db` against the authoritative runtime session store in `sessions.db` for chats whose catalogue row has an empty sessionId. Runs in-process and is dry-run by default. It proposes a repair only when the runtime row has a non-empty sessionId and the matching JSONL is proven present. Authoritative absence is reported as already absent and left alone; a permission or I/O probe failure blocks apply. It never writes `sessions.db`, transcript JSONLs, the history paging index, or the legacy orchestration DB copy, and never inserts a new catalogue row. Caps at `maxFixes` (default 200, ceiling 5000).",
    parameters: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description:
            "Agent whose session_index rows to scan. Default 'main'. Pass 'all' to sweep every agent (uses a separate pass per agent). Sessions are matched to session store entries strictly by `agent:<agentId>:` key prefix when the row's agentId column matches.",
        },
        apply: {
          type: "boolean",
          description:
            "When true, actually performs the upserts. When false (default), returns the proposal only. Always start with dry-run.",
        },
        sessionKeyPrefix: {
          type: "string",
          description:
            "Optional filter, e.g. `agent:main:aa:` to only repair webchat rows (most common case). When unset, scans every session_index row whose sessionId is empty for the selected agent.",
        },
        maxFixes: {
          type: "number",
          description:
            "Hard cap on how many fixes to propose/apply in this call. Default 200, ceiling 5000. The remainder is left for a subsequent call. Use a lower number for an initial cautious run; bump only after a dry-run confirms the proposals look correct.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const agentIdRaw = typeof params.agentId === "string" ? params.agentId.trim() : "main";
      const agentId = agentIdRaw || "main";
      const apply = params.apply === true;
      const sessionKeyPrefix =
        typeof params.sessionKeyPrefix === "string" && params.sessionKeyPrefix.trim()
          ? params.sessionKeyPrefix.trim()
          : null;
      const maxFixesRaw =
        typeof params.maxFixes === "number" && Number.isFinite(params.maxFixes)
          ? Math.floor(params.maxFixes)
          : DEFAULT_MAX_FIXES;
      const maxFixes = Math.max(1, Math.min(HARD_CEILING_MAX_FIXES, maxFixesRaw));

      let store: Record<string, any>;
      try {
        store = await loadSessionStore();
      } catch (e) {
        return err(
          "load_sessions_failed",
          `Could not read the session store: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      const stateDir = resolvePlayerOneStateDir();

      // GUARD #1: global "session store appears empty" abort.
      // If the state dir resolved wrong (e.g. on k8s where the path bug fell
      // back to ~/.1p instead of /data/state), loadSessionStore reads
      // an empty/missing tree and returns {}. Without this guard the rest of
      // the tool would silently say "nothing to fix" -- which is technically
      // safe but misleading. Bail loudly instead so the operator can check
      // their state dir.
      const totalStoreEntries = Object.keys(store).length;
      if (totalStoreEntries === 0) {
        return err(
          "sessions_store_empty",
          `loadSessionStore() returned 0 entries for ${stateDir}/agents/*. Refusing to proceed -- this is the smell of a misconfigured state dir (e.g. on k8s the stateDir should be /data/state, not ~/.1p). Run again only after confirming the state dir actually holds session data.`,
        );
      }

      let sweepAgents: string[];
      if (agentId === "all") {
        let catalogueRows;
        try {
          catalogueRows = sessionIndexList({ limit: 1_000_000, includeDeleted: false });
        } catch (e) {
          return err(
            "chat_catalogue_query_failed",
            `Could not enumerate 1p.db catalogue agents: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        sweepAgents = Array.from(
          new Set(
            [
              ...Object.keys(store).map((key) => parseAgentIdFromKey(key)),
              ...catalogueRows.map((row) => row.agentId || parseAgentIdFromKey(row.sessionKey)),
            ].filter((candidate): candidate is string => Boolean(candidate)),
          ),
        );
      } else {
        sweepAgents = [agentId];
      }

      // GUARD #2: per-agent "the session store says zero entries but session_index
      // disagrees" abort. This is the targeted version of #1: even if some
      // other agent has entries, the agent we're being asked to repair has
      // none -- so the only thing the tool could do is propose nothing and
      // skip every row with `no-runtime-session-entry`. Same smell, same bail.
      const perAgentStoreCounts: Record<string, number> = {};
      for (const a of sweepAgents) {
        const keyPrefix = `agent:${a}:`;
        let count = 0;
        for (const k of Object.keys(store)) {
          if (k === a || k.startsWith(keyPrefix)) {
            count++;
          }
        }
        perAgentStoreCounts[a] = count;
      }
      const emptyAgents = sweepAgents.filter((a) => perAgentStoreCounts[a] === 0);
      if (emptyAgents.length > 0) {
        // Check whether session_index has any non-zero count for these agents
        // -- if it does, that's the misconfigured-dir smell.
        const suspiciousAgents: string[] = [];
        for (const a of emptyAgents) {
          let rows;
          try {
            rows = sessionIndexList({ agentId: a, limit: 1, includeDeleted: false });
          } catch {
            rows = [];
          }
          if (rows.length > 0) {
            suspiciousAgents.push(a);
          }
        }
        if (suspiciousAgents.length > 0) {
          return err(
            "agent_sessions_store_empty",
            `Agents [${suspiciousAgents.join(", ")}] have rows in session_index but ZERO entries in the session store for ${stateDir}/agents/<id>. Refusing to proceed -- this is the May-2026 hardcoded-homedir bug shape: code resolved the state dir to the wrong path. Confirm getStateDir() is returning /data/state on k8s (or wherever the live sessions live) before retrying.`,
          );
        }
        // Otherwise the agent legitimately has no chats yet -- not suspicious,
        // just nothing to do. Fall through; the rest of the tool will report
        // a clean dry-run.
      }

      const proposed: ProposedFix[] = [];
      const skipped: SkipEntry[] = [];
      const probeErrors: TranscriptProbeError[] = [];
      const perAgentCandidates: Record<string, number> = {};
      let totalCandidatesScanned = 0;

      for (const a of sweepAgents) {
        let rows;
        try {
          rows = sessionIndexList({ agentId: a, limit: 1_000_000, includeDeleted: false });
        } catch (e) {
          skipped.push({
            sessionKey: `<agent:${a}>`,
            reason: "session_index_query_failed",
            detail: e instanceof Error ? e.message : String(e),
          });
          continue;
        }

        const candidates = rows.filter((r) => !r.sessionId);
        perAgentCandidates[a] = candidates.length;
        totalCandidatesScanned += candidates.length;

        for (const row of candidates) {
          if (proposed.length >= maxFixes) {
            break;
          }

          if (sessionKeyPrefix && !row.sessionKey.startsWith(sessionKeyPrefix)) {
            skipped.push({ sessionKey: row.sessionKey, reason: "prefix-filter" });
            continue;
          }

          const entry = store[row.sessionKey];
          if (!entry) {
            skipped.push({ sessionKey: row.sessionKey, reason: "no-runtime-session-entry" });
            continue;
          }

          const targetSessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
          if (!targetSessionId) {
            skipped.push({ sessionKey: row.sessionKey, reason: "runtime-session-id-empty" });
            continue;
          }

          const agentDirFromEntry =
            (entry && typeof entry === "object" && typeof entry.__agentDir === "string"
              ? entry.__agentDir
              : undefined) ||
            parseAgentIdFromKey(row.sessionKey) ||
            a;
          const jsonlPath = path.join(stateDir, "agents", agentDirFromEntry, "sessions", `${targetSessionId}.jsonl`);
          const transcriptProbe = probeTranscript(jsonlPath, targetSessionId);
          if (transcriptProbe.state === "absent") {
            skipped.push({
              sessionKey: row.sessionKey,
              reason: "transcript-already-absent",
              detail: jsonlPath,
            });
            continue;
          }
          if (transcriptProbe.state === "error") {
            const detail = `${transcriptProbe.code ?? "UNKNOWN"}: ${transcriptProbe.message}`;
            skipped.push({
              sessionKey: row.sessionKey,
              reason: "transcript-probe-failed",
              detail,
            });
            probeErrors.push({
              sessionKey: row.sessionKey,
              path: jsonlPath,
              code: transcriptProbe.code,
              message: transcriptProbe.message,
            });
            continue;
          }

          proposed.push({
            sessionKey: row.sessionKey,
            currentSessionId: row.sessionId ?? "",
            newSessionId: targetSessionId,
            jsonlPath,
            agentId: a,
            messageCount: row.messageCount ?? 0,
            title: row.title,
            createdAt: row.createdAt,
          });
        }
        if (proposed.length >= maxFixes) {
          break;
        }
      }

      const skipReasonCounts = skipped.reduce<Record<string, number>>((acc, s) => {
        acc[s.reason] = (acc[s.reason] || 0) + 1;
        return acc;
      }, {});

      const totals = {
        agentsScanned: sweepAgents,
        candidatesScannedPerAgent: perAgentCandidates,
        totalCandidatesScanned,
        proposedCount: proposed.length,
        skippedCount: skipped.length,
        skipReasonCounts,
        maxFixes,
        sessionKeyPrefix,
        capHit: totalCandidatesScanned > maxFixes && proposed.length >= maxFixes,
        probeErrorCount: probeErrors.length,
      };

      const SKIP_PREVIEW = 50;
      const responseSkipped =
        skipped.length > SKIP_PREVIEW
          ? {
              previewCount: SKIP_PREVIEW,
              omittedCount: skipped.length - SKIP_PREVIEW,
              preview: skipped.slice(0, SKIP_PREVIEW),
            }
          : { previewCount: skipped.length, omittedCount: 0, preview: skipped };

      if (!apply) {
        return ok({
          dryRun: true,
          totals,
          proposed,
          probeErrors,
          skipped: responseSkipped,
          note:
            probeErrors.length > 0
              ? `Dry run only. ${probeErrors.length} transcript probe(s) were uncertain, so apply will remain blocked until those paths can be read safely.`
              : proposed.length === 0
                ? "No fixable rows. There is no catalogue drift, or every candidate is already absent from the runtime store or transcript storage."
                : `Dry run only. Review the ${proposed.length} proposed fix(es), then call again with apply:true. Cap was ${maxFixes}; any remainder needs another call.`,
        });
      }

      if (probeErrors.length > 0) {
        return {
          ...err(
            "transcript_probe_failed",
            `Refusing to apply while ${probeErrors.length} transcript path(s) could not be verified.`,
          ),
          totals,
          probeErrors,
          proposed,
          skipped: responseSkipped,
        };
      }

      if (proposed.length === 0) {
        return ok({
          dryRun: false,
          totals,
          applied: [],
          skipped: responseSkipped,
          note: "Nothing to apply (no proposals survived the safety checks).",
        });
      }

      const entries: SessionIndexSessionIdRepairEntry[] = proposed.map((p) => ({
        sessionKey: p.sessionKey,
        sessionId: p.newSessionId,
        agentId: p.agentId,
      }));

      let result: { processed: number; missing: number; updated: number };
      try {
        result = sessionIndexRepairSessionIds(entries);
      } catch (e) {
        return err(
          "session_id_repair_failed",
          `sessionIndexRepairSessionIds threw: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      if (result.updated > 0) {
        emitSessionIndexUpdated("*", {
          action: "reindex",
          sessionKeys: entries.map((entry) => entry.sessionKey),
          updated: result.updated,
        });
      }

      return ok({
        dryRun: false,
        totals: {
          ...totals,
          appliedCount: result.updated,
          missingCount: result.missing, // expected 0 -- proposals came from existing rows
          processed: result.processed,
        },
        applied: proposed,
        skipped: responseSkipped,
        note: `Repaired ${result.updated} gateway chat-catalogue sessionId field(s) in-process. The runtime session store, transcript files, Trash proofs and history paging index were unchanged.`,
      });
    },
  };
}
