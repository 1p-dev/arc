import path from "node:path";
import { maintainRoutingStoreAsync } from "../agents/routing/store.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import type { HealthSummary, SlimHealthSummary } from "../commands/health.js";
import { resolveStateDir } from "../config/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS, reapStaleManagedTempEntries } from "../infra/managed-temp.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import { cleanOldMedia } from "../media/store.js";
import { abortChatRunById, type ChatAbortControllerEntry } from "./chat-abort.js";
import { runOrphanIndexSweep } from "./chat-history-index.js";
import type { ChatRunEntry } from "./server-chat.js";
import {
  DEDUPE_MAX,
  DEDUPE_TTL_MS,
  HEALTH_REFRESH_INTERVAL_MS,
  MAINTENANCE_SWEEP_INTERVAL_MS,
  ORPHAN_INDEX_SWEEP_INTERVAL_MS,
  TICK_INTERVAL_MS,
} from "./server-constants.js";
import { createInstanceOverviewEmitter } from "./server-methods/instance-overview.js";
import type { DedupeEntry } from "./server-shared.js";
import { formatError } from "./server-utils.js";
import { setBroadcastHealthUpdate } from "./server/health-state.js";
import { notifyInstanceOverviewChanged, setInstanceOverviewEmitter } from "./server/instance-overview-events.js";
import { pruneUsageEvents } from "./usage-db/store.js";

export function startGatewayMaintenanceTimers(params: {
  broadcast: (
    event: string,
    payload: unknown,
    opts?: {
      dropIfSlow?: boolean;
      stateVersion?: { presence?: number; health?: number };
    },
  ) => void;
  nodeSendToAllSubscribed: (event: string, payload: unknown) => void;
  /** Raw per-node send, for fan-outs that address their own set of nodes. */
  nodeSendEvent: (opts: { nodeId: string; event: string; payloadJSON?: string | null }) => void;
  getPresenceVersion: () => number;
  getHealthVersion: () => number;
  refreshGatewayHealthSnapshot: (opts?: { probe?: boolean }) => Promise<HealthSummary>;
  logHealth: { error: (msg: string) => void };
  dedupe: Map<string, DedupeEntry>;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  chatRunState: { abortedRuns: Map<string, number> };
  chatRunBuffers: Map<string, string>;
  chatDeltaSentAt: Map<string, number>;
  chatDeltaLastBroadcastLen: Map<string, number>;
  removeChatRun: (sessionId: string, clientRunId: string, sessionKey?: string) => ChatRunEntry | undefined;
  agentRunSeq: Map<string, number>;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
  mediaCleanupTtlMs?: number;
}): {
  tickInterval: ReturnType<typeof setInterval>;
  healthInterval: ReturnType<typeof setInterval>;
  dedupeCleanup: ReturnType<typeof setInterval>;
  mediaCleanup: ReturnType<typeof setInterval> | null;
  routingMaintenance: ReturnType<typeof setInterval>;
  tempCleanup: ReturnType<typeof setInterval>;
  usageRetention: ReturnType<typeof setInterval>;
  orphanIndexSweep: ReturnType<typeof setInterval>;
} {
  // `instance.overview.changed` -- operators by broadcast, node watchers one by
  // one. The emitter owns the "did anything actually change" question, so the
  // triggers below can fire on suspicion alone.
  setInstanceOverviewEmitter(
    createInstanceOverviewEmitter({
      broadcast: (event, payload) => params.broadcast(event, payload),
      nodeSendEvent: params.nodeSendEvent,
    }),
  );

  setBroadcastHealthUpdate((snap: SlimHealthSummary) => {
    params.broadcast("health", snap, {
      stateVersion: {
        presence: params.getPresenceVersion(),
        health: params.getHealthVersion(),
      },
    });
    params.nodeSendToAllSubscribed("health", snap);
    // The roster this snapshot carries -- ids, names, which is default -- is the
    // bulk of the overview, so every refresh is a candidate. The fingerprint in
    // the emitter decides whether anything actually moved.
    notifyInstanceOverviewChanged();
  });

  // periodic keepalive
  //
  // Every timer below goes through the periodic seam rather than `setInterval`,
  // so that a block landing on one of their cadences names the task instead of
  // naming nothing. They are the densest cluster of periodic work in the gateway
  // process, their periods are deliberately coprime (see `server-constants.ts`),
  // and the 0.3.210 tenant carried a standing ~300 ms block every 60 s at :39
  // that nobody has been able to attribute.
  const tickInterval = startPeriodicTask({
    name: "gateway-keepalive-broadcast",
    intervalMs: TICK_INTERVAL_MS,
    run: () => {
      const payload = { ts: Date.now() };
      params.broadcast("tick", payload, { dropIfSlow: true });
      params.nodeSendToAllSubscribed("tick", payload);
    },
  });

  // periodic health refresh to keep cached snapshot warm
  const healthInterval = startPeriodicTask({
    name: "gateway-health-refresh",
    intervalMs: HEALTH_REFRESH_INTERVAL_MS,
    run: () => params.refreshGatewayHealthSnapshot({ probe: true }),
    onError: (err) => params.logHealth.error(`refresh failed: ${formatError(err)}`),
  });

  // Prime cache so first client gets a snapshot without waiting.
  void params
    .refreshGatewayHealthSnapshot({ probe: true })
    .catch((err) => params.logHealth.error(`initial refresh failed: ${formatError(err)}`));

  // dedupe cache cleanup
  const runDedupeCleanup = () => {
    const AGENT_RUN_SEQ_MAX = 10_000;
    const now = Date.now();
    for (const [k, v] of params.dedupe) {
      if (now - v.ts > DEDUPE_TTL_MS) {
        params.dedupe.delete(k);
      }
    }
    if (params.dedupe.size > DEDUPE_MAX) {
      const entries = [...params.dedupe.entries()].toSorted((a, b) => a[1].ts - b[1].ts);
      for (let i = 0; i < params.dedupe.size - DEDUPE_MAX; i++) {
        params.dedupe.delete(entries[i][0]);
      }
    }

    if (params.agentRunSeq.size > AGENT_RUN_SEQ_MAX) {
      const excess = params.agentRunSeq.size - AGENT_RUN_SEQ_MAX;
      let removed = 0;
      for (const runId of params.agentRunSeq.keys()) {
        params.agentRunSeq.delete(runId);
        removed += 1;
        if (removed >= excess) {
          break;
        }
      }
    }

    for (const [runId, entry] of params.chatAbortControllers) {
      if (now <= entry.expiresAtMs) {
        continue;
      }
      abortChatRunById(
        {
          chatAbortControllers: params.chatAbortControllers,
          chatRunBuffers: params.chatRunBuffers,
          chatDeltaSentAt: params.chatDeltaSentAt,
          chatDeltaLastBroadcastLen: params.chatDeltaLastBroadcastLen,
          chatAbortedRuns: params.chatRunState.abortedRuns,
          removeChatRun: params.removeChatRun,
          agentRunSeq: params.agentRunSeq,
          broadcast: params.broadcast,
          nodeSendToSession: params.nodeSendToSession,
        },
        // request_timeout, not the default user_stop: this is the expiry
        // sweeper, and the abort reason drives user-facing copy ("You
        // stopped this response.") plus the tool-call synthetics.
        {
          runId,
          sessionKey: entry.sessionKey,
          stopReason: "timeout",
          abortReason: "request_timeout",
        },
      );
    }

    const ABORTED_RUN_TTL_MS = 60 * 60_000;
    for (const [runId, abortedAt] of params.chatRunState.abortedRuns) {
      if (now - abortedAt <= ABORTED_RUN_TTL_MS) {
        continue;
      }
      params.chatRunState.abortedRuns.delete(runId);
      params.chatRunBuffers.delete(runId);
      params.chatDeltaSentAt.delete(runId);
      params.chatDeltaLastBroadcastLen.delete(runId);
    }

    // Sweep stale buffers for runs that were never explicitly aborted.
    // Only reap orphaned buffers after the abort controller is gone; active
    // runs can legitimately sit idle while tools/models work.
    for (const [runId, lastSentAt] of params.chatDeltaSentAt) {
      if (params.chatRunState.abortedRuns.has(runId)) {
        continue; // already handled above
      }
      if (params.chatAbortControllers.has(runId)) {
        continue;
      }
      if (now - lastSentAt <= ABORTED_RUN_TTL_MS) {
        continue;
      }
      params.chatRunBuffers.delete(runId);
      params.chatDeltaSentAt.delete(runId);
      params.chatDeltaLastBroadcastLen.delete(runId);
    }
  };
  const dedupeCleanup = startPeriodicTask({
    name: "gateway-dedupe-sweep",
    intervalMs: MAINTENANCE_SWEEP_INTERVAL_MS,
    run: runDedupeCleanup,
  });

  // Model Router store hygiene: runtimes run for weeks, so expired voice
  // activations, per-chat rows for deleted sessions, and aged unavailable
  // flags are swept periodically (not just at boot). Live session keys come
  // from every agent's sessions.json; if collection fails or looks empty the
  // sweep is skipped (purges/WAL compaction still run) -- an empty key set
  // must never be allowed to wipe all per-chat routes.
  const runRoutingMaintenance = async (): Promise<void> => {
    let liveSessionKeys: Set<string> | undefined;
    try {
      const keys = new Set<string>();
      const sessionDirs = await resolveAgentSessionDirs(resolveStateDir(process.env));
      for (const sessionsDir of sessionDirs) {
        // Key-only scan -- no entry blob is deserialised for the live key set.
        for (const key of SessionStore.keys(path.join(sessionsDir, "sessions.json"))) {
          keys.add(key);
        }
      }
      if (keys.size > 0) {
        liveSessionKeys = keys;
      }
    } catch (err) {
      params.logHealth.error(`routing maintenance key collection failed: ${formatError(err)}`);
    }
    await maintainRoutingStoreAsync(liveSessionKeys ? { liveSessionKeys } : undefined);
  };

  const routingMaintenance = startPeriodicTask({
    name: "routing-store-maintenance",
    intervalMs: 6 * 60 * 60_000,
    run: runRoutingMaintenance,
    onError: (err) => params.logHealth.error(`routing maintenance failed: ${formatError(err)}`),
  });

  let tempCleanupInFlight: Promise<void> | null = null;
  const runTempCleanup = (): Promise<void> => {
    if (tempCleanupInFlight) {
      return tempCleanupInFlight;
    }
    tempCleanupInFlight = reapStaleManagedTempEntries()
      .then((result) => {
        if (result.failed > 0) {
          params.logHealth.error(
            `managed temp cleanup skipped ${result.failed} entr${result.failed === 1 ? "y" : "ies"} after filesystem errors`,
          );
        }
      })
      .catch((err) => {
        params.logHealth.error(`managed temp cleanup failed: ${formatError(err)}`);
      })
      .finally(() => {
        tempCleanupInFlight = null;
      });
    return tempCleanupInFlight;
  };

  const tempCleanup = startPeriodicTask({
    name: "managed-temp-sweep",
    intervalMs: MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS,
    run: runTempCleanup,
  });
  void runTempCleanup();

  // Per-call usage rows age out on a rolling window; the permanent daily
  // rollups beside them are never pruned, so spend history does not shrink --
  // only the ability to inspect individual calls does. Deletes run in batches
  // so this never holds the usage.db write lock against a live call.
  const runUsageRetention = (): void => {
    try {
      const pruned = pruneUsageEvents();
      if (pruned.deletedByCeiling > 0) {
        params.logHealth.error(
          `usage retention dropped ${pruned.deletedByCeiling} row(s) at the event ceiling; per-call history is shorter than the retention window`,
        );
      }
    } catch (err) {
      params.logHealth.error(`usage retention failed: ${formatError(err)}`);
    }
  };
  const usageRetention = startPeriodicTask({
    name: "usage-retention-prune",
    intervalMs: 60 * 60_000,
    run: runUsageRetention,
  });
  runUsageRetention();

  // The orphan chat-index sweep used to run only from inside readHistoryPage,
  // so it fired exactly as often as somebody opened a chat -- and never at all
  // on a tenant where nobody did, while stale rows kept arriving. Its batch and
  // interval were dials on a machine that was switched off. A timer gives it a
  // trigger that does not depend on anyone being logged in; the read-driven one
  // stays, because it is free clearance wherever the box is already busy.
  const orphanIndexSweep = startPeriodicTask({
    name: "chat-index-orphan-sweep",
    intervalMs: ORPHAN_INDEX_SWEEP_INTERVAL_MS,
    run: () => runOrphanIndexSweep(),
  });

  if (typeof params.mediaCleanupTtlMs !== "number") {
    return {
      tickInterval,
      healthInterval,
      dedupeCleanup,
      mediaCleanup: null,
      routingMaintenance,
      tempCleanup,
      usageRetention,
      orphanIndexSweep,
    };
  }

  let mediaCleanupInFlight: Promise<void> | null = null;
  const runMediaCleanup = () => {
    if (mediaCleanupInFlight) {
      return mediaCleanupInFlight;
    }
    mediaCleanupInFlight = cleanOldMedia(params.mediaCleanupTtlMs, {
      recursive: true,
      pruneEmptyDirs: true,
    })
      .catch((err) => {
        params.logHealth.error(`media cleanup failed: ${formatError(err)}`);
      })
      .finally(() => {
        mediaCleanupInFlight = null;
      });
    return mediaCleanupInFlight;
  };

  const mediaCleanup = startPeriodicTask({
    name: "media-cleanup",
    intervalMs: 60 * 60_000,
    run: runMediaCleanup,
  });

  void runMediaCleanup();

  return {
    tickInterval,
    healthInterval,
    dedupeCleanup,
    mediaCleanup,
    routingMaintenance,
    tempCleanup,
    usageRetention,
    orphanIndexSweep,
  };
}
