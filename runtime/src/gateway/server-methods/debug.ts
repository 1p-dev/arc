import * as fs from "fs/promises";
import { sessionIndexUsageWindows, type ProviderUsageWindow } from "../../chat-catalog/session-index.js";
import { captureHeapSnapshot, readHeapSnapshotStatus } from "../../infra/heap-snapshot.js";
import {
  findDeletedTranscriptById,
  listSessionKeys,
  loadSessionMeta,
  parseAgentIdFromKey,
  resolveSessionFile,
} from "../../sessions/session-files.js";
import {
  analyseTranscriptTokens,
  estimateTokens,
  mapTranscriptEntryForDebug,
  readSystemPrompt,
  readTranscript,
} from "../../sessions/transcript-read.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

// Tiny TTL cache for the topbar usage-chip aggregate. The SQL query behind it
// is sub-millisecond, but the UI polls per provider (ollama + xai) on every
// visible tab every 30s, so several identical calls can land in the same
// window -- the cache collapses them to one query. Anchored on globalThis
// because Player One evaluates the plugin module more than once per process.
const TOKEN_USAGE_CACHE_TTL_MS = 10_000;
type TokenUsageCacheEntry = { expiresAt: number; windows: ProviderUsageWindow[] };
const _gv = globalThis as Record<string, unknown>;
const tokenUsageCache: Map<string, TokenUsageCacheEntry> =
  (_gv.__g1_tokenUsageCache as Map<string, TokenUsageCacheEntry>) ?? new Map();
_gv.__g1_tokenUsageCache = tokenUsageCache;

/**
 * Register every `debug.*` runtime method used by the operator-facing
 * /debug surface and by the UI's session-inspector pane:
 *   - debug.eventloop — measures real event-loop lag with a 0ms timer
 *   - debug.forge_search — exercises the Forge template search (used to
 *     verify a fresh install indexed the bundled packs)
 *   - debug.profile.start / .stop — on-demand CPU profiling via the
 *     Node inspector protocol; writes a .cpuprofile to /tmp for kubectl cp
 *   - debug.session.list — list session transcripts for an agent, with
 *     filter + pagination, returns label / model / token counts
 *   - debug.session.read — read a transcript by sessionKey, sessionId, or
 *     direct path; supports offset/limit, role filter, optional full
 *     system prompt + token breakdown
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/debug.ts`); the
 * six reads stay at `operator.read`, the profiler pair at `operator.write`, and
 * `debug.heapsnapshot` at `operator.admin` because a V8 heap snapshot contains
 * live tokens and secrets from the gateway's memory. `api.logger.info` became
 * `context.logGateway.info`, which is the same sink.
 *
 * The profiler stores its inspector Session on `globalThis.__cpuProfileSession`
 * so a start/stop pair survives the Player One double-eval of the plugin
 * module (same pattern as the other guards documented in the
 * modularisation engram note).
 */
export const debugHandlers: GatewayRequestHandlers = {
  // --- Event loop health probe ---

  "debug.eventloop": async ({ respond }) => {
    const start = Date.now();
    // Measure actual event loop delay: schedule a 0ms timer and see how long it takes
    const lag = await new Promise<number>((resolve) => {
      const t0 = Date.now();
      setTimeout(() => resolve(Date.now() - t0), 0);
    });
    respond(true, {
      lagMs: lag,
      respondMs: Date.now() - start,
      uptime: process.uptime(),
      memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
    });
  },

  // --- Forge template search debug (trigger from ws-rpc) ---

  "debug.forge_search": async ({ params, respond }) => {
    try {
      const query = typeof params?.query === "string" ? params.query : "website builder";
      const limit = typeof params?.limit === "number" ? params.limit : 8;
      const { searchForgeTemplates } = await import("../../agents/forge/template-search.js");
      const results = await searchForgeTemplates(query, limit);
      respond(true, {
        query,
        count: results.length,
        results: results.map((r: any) => ({
          id: r.template.id,
          title: r.template.title,
          name: r.template.name,
          score: r.score,
        })),
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? String(err), stack: err?.stack });
    }
  },

  // --- CPU profiler (on-demand via inspector protocol) ---

  "debug.profile.start": async ({ respond }) => {
    // One profile at a time. The session lives only in this slot, so a second
    // start used to replace it and leave the first profiling, unreachable,
    // until the process exited (it happened on mai, 2026-10-03).
    if ((globalThis as any).__cpuProfileSession) {
      const startedAt = (globalThis as any).__cpuProfileStartedAt;
      respond(false, {
        code: "profile_already_running",
        message: `A CPU profile is already running${typeof startedAt === "number" ? ` (started ${Date.now() - startedAt} ms ago)` : ""}; stop it with debug.profile.stop first.`,
      });
      return;
    }
    let session: import("node:inspector/promises").Session | null = null;
    try {
      const inspector = await import("node:inspector/promises");
      session = new inspector.Session();
      session.connect();
      await session.post("Profiler.enable");
      await session.post("Profiler.start");
      (globalThis as any).__cpuProfileSession = session;
      (globalThis as any).__cpuProfileStartedAt = Date.now();
      respond(true, { status: "profiling started" });
    } catch (err: any) {
      // A session that connected but never became the slot's is closed here,
      // or nothing could ever stop it.
      try {
        session?.disconnect();
      } catch {
        // already closed
      }
      respond(false, { message: err?.message ?? "Failed to start profiler" });
    }
  },

  "debug.profile.stop": async ({ respond, context }) => {
    try {
      const session = (globalThis as any).__cpuProfileSession;
      if (!session) {
        respond(false, { message: "No active profiling session" });
        return;
      }
      const { profile } = (await session.post("Profiler.stop")) as { profile: unknown };
      await session.post("Profiler.disable");
      session.disconnect();
      delete (globalThis as any).__cpuProfileSession;
      const elapsed = Date.now() - ((globalThis as any).__cpuProfileStartedAt ?? 0);
      delete (globalThis as any).__cpuProfileStartedAt;

      // Write to /tmp so we can kubectl cp it out
      const outPath = `/tmp/cpu-profile-${Date.now()}.cpuprofile`;
      const fsSync = await import("node:fs");
      fsSync.writeFileSync(outPath, JSON.stringify(profile));
      context.logGateway.info(`[debug] CPU profile saved: ${outPath} (${elapsed}ms)`);
      respond(true, { path: outPath, elapsed });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to stop profiler" });
    }
  },

  // --- Memory breakdown (cheap; tells us where RSS lives) ---
  // rss = total resident; heapUsed = live JS objects (what a heap snapshot
  // attributes); external + arrayBuffers = off-heap native/buffers (a JS heap
  // snapshot will NOT show these). If rss >> heapUsed, the memory is native/
  // buffers/code, not JS objects.
  "debug.meminfo": async ({ respond }) => {
    try {
      const v8 = await import("node:v8");
      const mu = process.memoryUsage();
      const hs = v8.getHeapStatistics();
      const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;
      respond(true, {
        rssMB: mb(mu.rss),
        heapTotalMB: mb(mu.heapTotal),
        heapUsedMB: mb(mu.heapUsed),
        externalMB: mb(mu.external),
        arrayBuffersMB: mb(mu.arrayBuffers),
        nativeIshMB: mb(mu.rss - mu.heapTotal - mu.external),
        heapSizeLimitMB: mb(hs.heap_size_limit),
        uptime: Math.round(process.uptime()),
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? String(err) });
    }
  },

  // --- Heap snapshot (writes a protected .heapsnapshot under <stateDir>/diagnostics/heapsnapshots) ---
  // Synchronous V8 serialize -- blocks the event loop while it writes (seconds
  // to minutes for a large heap). Protected with 0o700/0o600 permissions,
  // single-flight lock, fail-closed disk admission, atomic write, latest.json
  // status record, and retention pruning (kept for 1 hour, max 2 snapshots, max 2 GiB).
  // Pass `{ statusOnly: true }` to inspect status without starting a capture.
  "debug.heapsnapshot": async ({ params, respond, context }) => {
    try {
      const { statusOnly } = (params ?? {}) as { statusOnly?: boolean };
      if (statusOnly === true) {
        respond(true, readHeapSnapshotStatus());
        return;
      }
      context.logGateway.info("[debug] heap snapshot requested");
      const result = await captureHeapSnapshot();
      if (!result.ok) {
        context.logGateway.warn(`[debug] heap snapshot refused/failed (${result.code}): ${result.message}`);
        respond(false, {
          code: result.code,
          message: result.message,
          ...(result.startedAt !== undefined ? { startedAt: result.startedAt } : {}),
          ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
          ...(result.estimatedBytes !== undefined ? { estimatedBytes: result.estimatedBytes } : {}),
          retention: result.retention,
        });
        return;
      }
      context.logGateway.info(
        `[debug] heap snapshot saved: ${result.path} (${result.sizeMB}MB, ${result.elapsedMs}ms, pruned=${result.prunedCount})`,
      );
      respond(true, {
        path: result.path,
        filename: result.filename,
        sizeBytes: result.sizeBytes,
        sizeMB: result.sizeMB,
        elapsedMs: result.elapsedMs,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        prunedCount: result.prunedCount,
        retention: result.retention,
      });
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : "Failed to write heap snapshot";
      context.logGateway.warn(`[debug] heap snapshot failed: ${message}`);
      respond(false, { message });
    }
  },

  // --- Debug session inspection (UI) ---

  "debug.session.list": async ({ params, respond }) => {
    try {
      const { agentId, label, hoursAgo, limit, offset } = (params ?? {}) as {
        agentId?: string;
        label?: string;
        hoursAgo?: number;
        limit?: number;
        offset?: number;
      };
      const minUpdatedAt = hoursAgo ? Date.now() - hoursAgo * 60 * 60 * 1000 : undefined;
      const sessions = await listSessionKeys({ agentId, labelContains: label, minUpdatedAt });
      const start = offset ?? 0;
      const sliced = sessions.slice(start, start + (limit ?? 50));
      respond(true, {
        total: sessions.length,
        showing: sliced.length,
        offset: start,
        sessions: sliced.map((s: any) => ({
          sessionKey: s.sessionKey,
          sessionId: s.sessionId,
          agentId: s.agentId,
          label: s.label ?? s.displayName,
          model: s.model,
          provider: s.modelProvider,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          totalTokens: s.totalTokens,
          contextTokens: s.contextTokens,
          spawnedBy: s.spawnedBy,
          spawnDepth: s.spawnDepth,
          loadedTools: s.loadedTools,
          loadedSkills: s.loadedSkills,
          updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : undefined,
        })),
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list sessions" });
    }
  },

  // Server-side token aggregate for the topbar usage chips (Ollama / Grok).
  // Served from the SQLite session-index: one indexed SQL SUM per window,
  // filtered by provider. The old path read AND synchronously JSON.parsed every
  // agent's sessions.json on every poll, then iterated all sessions in JS --
  // seconds of event-loop-blocking work on a busy tenant, fired every 30s per
  // visible tab per provider. A short TTL cache collapses concurrent polls.
  "debug.session.tokenUsage": async ({ params, respond }) => {
    try {
      const { providerContains, windowsHours } = (params ?? {}) as {
        providerContains?: string;
        windowsHours?: number[];
      };
      const hoursList =
        Array.isArray(windowsHours) && windowsHours.length > 0
          ? windowsHours.filter((h) => typeof h === "number" && h > 0)
          : [1, 24, 168];

      const needle = providerContains?.trim().toLowerCase() ?? "";
      const cacheKey = `${needle}|${hoursList.join(",")}`;
      const cached = tokenUsageCache.get(cacheKey);
      const nowMs = Date.now();
      if (cached && cached.expiresAt > nowMs) {
        respond(true, { windows: cached.windows });
        return;
      }

      const windows = sessionIndexUsageWindows(hoursList, needle || undefined);
      tokenUsageCache.set(cacheKey, { expiresAt: nowMs + TOKEN_USAGE_CACHE_TTL_MS, windows });
      respond(true, { windows });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to aggregate session token usage" });
    }
  },

  "debug.session.read": async ({ params, respond, context }) => {
    try {
      const {
        sessionKey,
        sessionId: paramSessionId,
        transcriptFile: paramTranscriptFile,
        offset,
        limit,
        roles,
        messagesOnly,
        fullSystemPrompt,
        tokenAnalysis,
      } = (params ?? {}) as {
        sessionKey?: string;
        sessionId?: string;
        transcriptFile?: string;
        offset?: number;
        limit?: number;
        roles?: string[];
        // When false, also return non-message typed records (session header,
        // model_change, thinking/effort change, custom events). Defaults to
        // true so existing callers are unaffected.
        messagesOnly?: boolean;
        fullSystemPrompt?: boolean;
        tokenAnalysis?: boolean;
      };

      let filePath: string | null = null;
      let meta: Record<string, unknown> | null = null;
      let resolvedSessionId = paramSessionId;

      if (paramTranscriptFile) {
        try {
          await fs.access(paramTranscriptFile);
          filePath = paramTranscriptFile;
        } catch {
          /* not found */
        }
      }

      if (!filePath && sessionKey) {
        const storeMeta = await loadSessionMeta(sessionKey);
        if (storeMeta) {
          meta = storeMeta as any;
          resolvedSessionId = (storeMeta as any).sessionId;
          filePath = await resolveSessionFile(storeMeta as any, sessionKey);
        } else {
          const agentDir = parseAgentIdFromKey(sessionKey);
          if (agentDir && paramSessionId) {
            filePath = await findDeletedTranscriptById(agentDir, paramSessionId);
          }
        }
      }

      if (!filePath && resolvedSessionId && sessionKey) {
        const agentDir = parseAgentIdFromKey(sessionKey);
        if (agentDir) {
          filePath = await findDeletedTranscriptById(agentDir, resolvedSessionId);
        }
      }

      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      const { entries, total, fileBytes } = await readTranscript(filePath, {
        offset,
        limit: limit ?? 100,
        roles,
        messagesOnly: messagesOnly ?? true,
      });

      const result: Record<string, unknown> = {
        sessionKey: sessionKey ?? "(direct file)",
        sessionId: resolvedSessionId,
        transcriptFile: filePath,
        transcriptBytes: fileBytes,
        totalMessages: total,
        showing: entries.length,
        offset: offset ?? 0,
      };

      if (meta) {
        result.model = (meta as any).model;
        result.provider = (meta as any).modelProvider;
      }

      // One shared mapper with the debug_session_read agent tool -- surfaces
      // system entries (playerOneSystem), real per-message usage, and metadata.
      result.messages = entries.map((entry: any, idx: number) =>
        mapTranscriptEntryForDebug(entry, (offset ?? 0) + idx),
      );

      if (fullSystemPrompt) {
        const sysPrompt = await readSystemPrompt(filePath);
        result.systemPrompt = sysPrompt;
        if (sysPrompt) {
          result.systemPromptLength = sysPrompt.length;
          result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
        }
      }

      if (tokenAnalysis) {
        result.tokenBreakdown = await analyseTranscriptTokens(filePath);
      }

      if (meta) {
        // This is the raw developer diagnostic. Return the complete stored
        // session record rather than maintaining a lossy projection that can
        // drift whenever the runtime adds metadata. __agentDir is an internal
        // lookup hint injected by this module, not part of the stored record.
        const storedMeta = { ...meta };
        delete storedMeta.__agentDir;
        result.meta = storedMeta;
      }

      respond(true, result);
    } catch (err: any) {
      // This handler deletes `__agentDir` from its SUCCESS payload so a caller
      // never learns where a transcript lives. A raw fs message puts it
      // straight back: `ENOENT: no such file or directory, open '<abs path>'`.
      // The detail goes to the runtime log, where an operator can still get it.
      context.logGateway.warn(`[debug] session read failed: ${formatForLog(err)}`);
      respond(false, { message: "Failed to read session." });
    }
  },
};
