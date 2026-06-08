import * as fs from "fs/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  analyseTranscriptTokens,
  estimateTokens,
  findDeletedTranscriptById,
  listSessionKeys,
  loadSessionStore,
  parseAgentIdFromKey,
  readSystemPrompt,
  readTranscript,
  resolveSessionFile,
} from "../tools/debug-utils.js";

/**
 * Register every `debug.*` gateway method used by the operator-facing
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
 * The profiler stores its inspector Session on `globalThis.__cpuProfileSession`
 * so a start/stop pair survives the OpenClaw double-eval of the plugin
 * module (same pattern as the other guards documented in the
 * modularisation engram note).
 */
export function registerDebugRpcs(api: OpenClawPluginApi): void {
  // --- Event loop health probe ---

  api.registerGatewayMethod("debug.eventloop", async ({ respond }: any) => {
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
  });

  // --- Forge template search debug (trigger from ws-rpc) ---

  api.registerGatewayMethod("debug.forge_search", async ({ params, respond }: any) => {
    try {
      const query = typeof params?.query === "string" ? params.query : "website builder";
      const limit = typeof params?.limit === "number" ? params.limit : 8;
      const { searchForgeTemplates } = await import("../forge-templates.js");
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
  });

  // --- CPU profiler (on-demand via inspector protocol) ---

  api.registerGatewayMethod("debug.profile.start", async ({ respond }: any) => {
    try {
      const inspector = await import("node:inspector/promises");
      const session = new inspector.Session();
      session.connect();
      await session.post("Profiler.enable");
      await session.post("Profiler.start");
      (globalThis as any).__cpuProfileSession = session;
      (globalThis as any).__cpuProfileStartedAt = Date.now();
      respond(true, { status: "profiling started" });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to start profiler" });
    }
  });

  api.registerGatewayMethod("debug.profile.stop", async ({ respond }: any) => {
    try {
      const session = (globalThis as any).__cpuProfileSession;
      if (!session) {
        respond(false, { message: "No active profiling session" });
        return;
      }
      const { profile } = await session.post("Profiler.stop") as { profile: unknown };
      await session.post("Profiler.disable");
      session.disconnect();
      delete (globalThis as any).__cpuProfileSession;
      const elapsed = Date.now() - ((globalThis as any).__cpuProfileStartedAt ?? 0);
      delete (globalThis as any).__cpuProfileStartedAt;

      // Write to /tmp so we can kubectl cp it out
      const outPath = `/tmp/cpu-profile-${Date.now()}.cpuprofile`;
      const fsSync = await import("node:fs");
      fsSync.writeFileSync(outPath, JSON.stringify(profile));
      api.logger.info(`[debug] CPU profile saved: ${outPath} (${elapsed}ms)`);
      respond(true, { path: outPath, elapsed });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to stop profiler" });
    }
  });

  // --- Memory breakdown (cheap; tells us where RSS lives) ---
  // rss = total resident; heapUsed = live JS objects (what a heap snapshot
  // attributes); external + arrayBuffers = off-heap native/buffers (a JS heap
  // snapshot will NOT show these). If rss >> heapUsed, the memory is native/
  // buffers/code, not JS objects.
  api.registerGatewayMethod("debug.meminfo", async ({ respond }: any) => {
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
  });

  // --- Heap snapshot (writes a .heapsnapshot to /tmp for attribution) ---
  // Synchronous serialize -- briefly blocks the loop while it writes (seconds
  // for a multi-GB heap). Copy out with kubectl cp / scp and open in Chrome
  // DevTools (Memory tab), or summarise top retainers by constructor offline.
  api.registerGatewayMethod("debug.heapsnapshot", async ({ respond }: any) => {
    try {
      const v8 = await import("node:v8");
      const fsSync = await import("node:fs");
      const outPath = `/tmp/heap-${Date.now()}.heapsnapshot`;
      const t0 = Date.now();
      v8.writeHeapSnapshot(outPath);
      const sizeMB = Math.round(fsSync.statSync(outPath).size / 1048576);
      api.logger.info(`[debug] heap snapshot saved: ${outPath} (${sizeMB}MB, ${Date.now() - t0}ms)`);
      respond(true, { path: outPath, sizeMB, elapsedMs: Date.now() - t0 });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to write heap snapshot" });
    }
  });

  // --- Debug session inspection (UI) ---

  api.registerGatewayMethod("debug.session.list", async ({ params, respond }: any) => {
    try {
      const { agentId, label, hoursAgo, limit, offset } = (params ?? {}) as {
        agentId?: string; label?: string; hoursAgo?: number; limit?: number; offset?: number;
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
  });

  // Server-side token aggregate over the session store. The topbar usage chip
  // used to pull debug.session.list { limit: 500 } (~100KB) every 30s on every
  // page just to SUM tokens for one provider (Ollama) across rolling windows.
  // This returns only the per-window sums — a few numbers — instead.
  api.registerGatewayMethod("debug.session.tokenUsage", async ({ params, respond }: any) => {
    try {
      const { providerContains, windowsHours } = (params ?? {}) as {
        providerContains?: string;
        windowsHours?: number[];
      };
      const hoursList = Array.isArray(windowsHours) && windowsHours.length > 0
        ? windowsHours.filter((h) => typeof h === "number" && h > 0)
        : [1, 24, 168];
      const maxHours = Math.max(...hoursList);
      const now = Date.now();
      const sessions = await listSessionKeys({ minUpdatedAt: now - maxHours * 60 * 60 * 1000 });
      const needle = providerContains?.toLowerCase();
      const windows = hoursList.map((hours) => ({ hours, totalTokens: 0, sessionCount: 0 }));
      for (const s of sessions as any[]) {
        if (needle && !String(s.modelProvider ?? "").toLowerCase().includes(needle)) continue;
        const at = s.updatedAt ? new Date(s.updatedAt).getTime() : 0;
        const tokens = Number(s.totalTokens ?? 0);
        for (const w of windows) {
          if (at >= now - w.hours * 60 * 60 * 1000) {
            w.totalTokens += tokens;
            w.sessionCount += 1;
          }
        }
      }
      respond(true, { windows });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to aggregate session token usage" });
    }
  });

  api.registerGatewayMethod("debug.session.read", async ({ params, respond }: any) => {
    try {
      const {
        sessionKey, sessionId: paramSessionId, transcriptFile: paramTranscriptFile,
        offset, limit, roles, fullSystemPrompt, tokenAnalysis,
      } = (params ?? {}) as {
        sessionKey?: string; sessionId?: string; transcriptFile?: string;
        offset?: number; limit?: number; roles?: string[];
        fullSystemPrompt?: boolean; tokenAnalysis?: boolean;
      };

      let filePath: string | null = null;
      let meta: Record<string, unknown> | null = null;
      let resolvedSessionId = paramSessionId;

      if (paramTranscriptFile) {
        try { await fs.access(paramTranscriptFile); filePath = paramTranscriptFile; } catch { /* not found */ }
      }

      if (!filePath && sessionKey) {
        const store = await loadSessionStore();
        const storeMeta = store[sessionKey];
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
        if (agentDir) filePath = await findDeletedTranscriptById(agentDir, resolvedSessionId);
      }

      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      const { entries, total, fileBytes } = await readTranscript(filePath, {
        offset, limit: limit ?? 100, roles,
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

      result.messages = entries.map((entry: any, idx: number) => {
        const msg = entry.message;
        if (!msg) {
          // Surface compaction entries so the debug view can show the summary
          // (the prompt the model actually starts from after a compaction).
          if (entry.type === "compaction") {
            const summary = typeof entry.summary === "string" ? entry.summary : "";
            return {
              index: (offset ?? 0) + idx,
              role: "compaction",
              type: "compaction",
              content: summary,
              contentLength: summary.length,
              estimatedTokens: summary ? estimateTokens(summary) : 0,
              firstKeptEntryId: entry.firstKeptEntryId,
              tokensBefore: entry.tokensBefore,
              fromHook: entry.fromHook,
              timestamp: entry.timestamp,
            };
          }
          return { index: (offset ?? 0) + idx, raw: entry };
        }
        const out: Record<string, unknown> = { index: (offset ?? 0) + idx, role: msg.role };
        if (typeof msg.content === "string") {
          out.content = msg.content;
          out.contentLength = msg.content.length;
          out.estimatedTokens = estimateTokens(msg.content);
        } else if (msg.content != null) {
          out.content = msg.content;
          out.estimatedTokens = estimateTokens(msg.content);
        }
        if (msg.toolCalls?.length > 0) {
          out.toolCalls = msg.toolCalls.map((tc: any) => ({
            id: tc.id, name: tc.function?.name ?? tc.name,
            arguments: tc.function?.arguments ?? tc.arguments,
          }));
          out.toolCallCount = msg.toolCalls.length;
        }
        if (msg.role === "tool") { out.toolCallId = msg.toolCallId; out.toolName = msg.name; }
        if (msg.timestamp) out.timestamp = msg.timestamp;
        return out;
      });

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
        result.meta = {
          label: (meta as any).label,
          displayName: (meta as any).displayName,
          inputTokens: (meta as any).inputTokens,
          outputTokens: (meta as any).outputTokens,
          totalTokens: (meta as any).totalTokens,
          contextTokens: (meta as any).contextTokens,
          spawnedBy: (meta as any).spawnedBy,
          spawnDepth: (meta as any).spawnDepth,
          updatedAt: (meta as any).updatedAt ? new Date((meta as any).updatedAt).toISOString() : undefined,
        };
      }

      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read session" });
    }
  });
}
