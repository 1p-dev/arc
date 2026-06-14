/**
 * oc_session_index_repair -- in-process repair for session_index sessionId drift.
 *
 * Why this exists:
 * - On k8s tenants `OPENCLAW_GATEWAY_URL` is the public ingress URL.
 *   The earlier WS-based recovery tools (`oc_sessions_recover_all` & co.)
 *   honoured that env var, so they tried to open a WebSocket through
 *   Cloudflare and failed at the 101 upgrade.
 * - The plugin runs in the SAME process as the gateway, so it has no
 *   business going through WebSockets in the first place. Direct DB
 *   primitives + a `loadSessionStore()` read are all that's needed.
 *
 * What this tool does (and does NOT do):
 * - Reads the gateway session store (per-agent, via `loadSessionStore()`,
 *   which is now SQLite-backed) and the live `session_index` rows directly.
 * - Compares: rows where `session_index.sessionId` is empty/null BUT
 *   the gateway session store has a non-empty sessionId AND the JSONL exists on
 *   disk -- these are Class 3 drift entries that the lifecycle hook
 *   failed to populate. Sets `sessionId` on those rows.
 * - **Never** touches `sessions.json` or the transcript JSONLs.
 * - **Never** creates a row in `session_index`. Only updates the
 *   sessionId of rows that already exist.
 * - **Never** writes anything unless `apply: true`. Dry-run is the
 *   default.
 *
 * Safety: hard cap of 5000 proposed fixes per call; default 200.
 *
 * This tool replaces the WS-based `oc_sessions_recover_all` for the
 * specific case it was originally written to solve (Class 3 + Class 4c
 * matched orphans where session_index has lost the sessionId). For
 * orphan adoption (sessions.json entry missing entirely), or
 * archive-restoration, the existing `oc_sessions_adopt` /
 * `oc_sessions_restore_from_archive` tools still apply -- once the
 * loopback URL bug in their `withGateway()` is fixed.
 *
 * TEMPORARY marker not used here: this tool is intended to be
 * permanent. Once the v0.2.15 procedure is updated to call it, the
 * temp WS tools can be retired.
 */

import * as path from "path";
import * as fs from "fs";

import { loadSessionStore, getStateDir, parseAgentIdFromKey } from "./debug-utils.js";
import {
  sessionIndexList,
  sessionIndexRepairSessionIds,
  type SessionIndexSessionIdRepairEntry,
} from "../session-index.js";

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

export function createSessionIndexRepairTool() {
  return {
    name: "oc_session_index_repair",
    label: "Repair session_index drift (in-process, dry-run by default)",
    description:
      "Reconciles `session_index.sessionId` against `sessions.json` (the authoritative map) for chats whose sidebar row exists but whose sessionId is empty -- the visible 'sidebar shows it, clicking gives nothing' failure on k8s tenants. Runs IN-PROCESS (no WebSocket, no auth dance, works on every install). DRY-RUN BY DEFAULT (`apply: false`): returns the proposed fixes so the agent can review before writing. Only proposes a fix when (1) the session_index row has empty/null sessionId, (2) sessions.json has a non-empty sessionId for the same sessionKey, AND (3) the JSONL at that sessionId exists on disk. Never touches sessions.json. Never touches transcript JSONLs. Never inserts new session_index rows. Caps at `maxFixes` (default 200, ceiling 5000). Returns structured totals + the proposed/applied/skipped lists with reasons. Use this instead of `oc_sessions_recover_all` for the 'NULL-sessionId in session_index' failure mode -- the latter goes through a WebSocket that fails on k8s tenants where OPENCLAW_GATEWAY_URL is the public ingress URL.",
    parameters: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description:
            "Agent whose session_index rows to scan. Default 'main'. Pass 'all' to sweep every agent (uses a separate pass per agent). Sessions are matched to sessions.json entries strictly by `agent:<agentId>:` key prefix when the row's agentId column matches.",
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
          `Could not read sessions.json: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      const stateDir = getStateDir();

      // GUARD #1: global "sessions.json appears empty" abort.
      // If the state dir resolved wrong (e.g. on k8s where the path bug fell
      // back to ~/.openclaw instead of /data/state), loadSessionStore reads
      // an empty/missing tree and returns {}. Without this guard the rest of
      // the tool would silently say "nothing to fix" -- which is technically
      // safe but misleading. Bail loudly instead so the operator can check
      // their state dir.
      const totalStoreEntries = Object.keys(store).length;
      if (totalStoreEntries === 0) {
        return err(
          "sessions_store_empty",
          `loadSessionStore() returned 0 entries scanning ${stateDir}/agents/*/sessions/sessions.json. Refusing to proceed -- this is the smell of a misconfigured state dir (e.g. on k8s the stateDir should be /data/state, not ~/.openclaw). Run again only after confirming the directory actually has sessions.json files with content.`,
        );
      }

      const sweepAgents: string[] =
        agentId === "all"
          ? Array.from(new Set(Object.keys(store).map((k) => parseAgentIdFromKey(k)).filter(Boolean) as string[]))
          : [agentId];

      // GUARD #2: per-agent "sessions.json says zero entries but session_index
      // disagrees" abort. This is the targeted version of #1: even if some
      // other agent has entries, the agent we're being asked to repair has
      // none -- so the only thing the tool could do is propose nothing and
      // skip every row with `no-sessions.json-entry`. Same smell, same bail.
      const perAgentStoreCounts: Record<string, number> = {};
      for (const a of sweepAgents) {
        const keyPrefix = `agent:${a}:`;
        let count = 0;
        for (const k of Object.keys(store)) {
          if (k === a || k.startsWith(keyPrefix)) count++;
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
          if (rows.length > 0) suspiciousAgents.push(a);
        }
        if (suspiciousAgents.length > 0) {
          return err(
            "agent_sessions_store_empty",
            `Agents [${suspiciousAgents.join(", ")}] have rows in session_index but ZERO entries in sessions.json at ${stateDir}/agents/<id>/sessions/sessions.json. Refusing to proceed -- this is the May-2026 hardcoded-homedir bug shape: code resolved the state dir to the wrong path. Confirm getStateDir() is returning /data/state on k8s (or wherever the live sessions live) before retrying.`,
          );
        }
        // Otherwise the agent legitimately has no chats yet -- not suspicious,
        // just nothing to do. Fall through; the rest of the tool will report
        // a clean dry-run.
      }

      const proposed: ProposedFix[] = [];
      const skipped: SkipEntry[] = [];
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
          if (proposed.length >= maxFixes) break;

          if (sessionKeyPrefix && !row.sessionKey.startsWith(sessionKeyPrefix)) {
            skipped.push({ sessionKey: row.sessionKey, reason: "prefix-filter" });
            continue;
          }

          const entry = store[row.sessionKey];
          if (!entry) {
            skipped.push({ sessionKey: row.sessionKey, reason: "no-sessions.json-entry" });
            continue;
          }

          const targetSessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
          if (!targetSessionId) {
            skipped.push({ sessionKey: row.sessionKey, reason: "sessions.json-also-empty" });
            continue;
          }

          const agentDirFromEntry =
            (entry && typeof entry === "object" && typeof (entry as any).__agentDir === "string"
              ? (entry as any).__agentDir
              : undefined) ||
            parseAgentIdFromKey(row.sessionKey) ||
            a;
          const jsonlPath = path.join(
            stateDir,
            "agents",
            agentDirFromEntry,
            "sessions",
            `${targetSessionId}.jsonl`,
          );
          if (!fs.existsSync(jsonlPath)) {
            skipped.push({
              sessionKey: row.sessionKey,
              reason: "jsonl-missing-on-disk",
              detail: jsonlPath,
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
        if (proposed.length >= maxFixes) break;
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
          skipped: responseSkipped,
          note:
            proposed.length === 0
              ? "No fixable rows. Either no session_index drift, or every candidate failed the JSONL/sessions.json safety checks."
              : `Dry run -- nothing written. Review the ${proposed.length} proposed fix(es), then re-call with apply:true to repair. Cap was ${maxFixes}; remainder will need a second call.`,
        });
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
        note: `Repaired ${result.updated} session_index sessionId field(s) in-process. No sessions.json or JSONL changes were made. UI sidebar entries for these chats will resolve on the next refresh.`,
      });
    },
  };
}
