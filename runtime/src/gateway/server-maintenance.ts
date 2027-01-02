import path from "node:path";
import { maintainRoutingStoreAsync } from "../agents/routing/store.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import { runOutsideAnyTurn } from "../agents/turn-use-scope.js";
import type { HealthSummary, SlimHealthSummary } from "../commands/health.js";
import { resolveStateDir } from "../config/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS, reapStaleManagedTempEntries } from "../infra/managed-temp.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import { markGatewayMediaRetention } from "../media/gateway-retention.js";
import { cleanOldMedia } from "../media/store.js";
import {
  BACKFILL_INTERVAL_MS as CHAT_MEANING_BACKFILL_INTERVAL_MS,
  runScheduledChatMeaningRound,
} from "../search/chat-meaning/backfill.js";
import { productionChatMeaningDeps } from "../search/chat-meaning/deps.js";
import { sweepStaleVaultMaterialDirs, VAULT_MATERIAL_SWEEP_INTERVAL_MS } from "../vault/material-sweep.js";
import { abortChatRunById, type ChatAbortControllerEntry } from "./chat-abort.js";
import { runOrphanIndexSweep } from "./chat-history-index.js";
import { harnessHeartbeatJob } from "./harness-heartbeat.js";
import { type MaintenanceJob, type MaintenanceScheduler, startMaintenanceScheduler } from "./maintenance-scheduler.js";
import { pausedAccountUsageRecheckJob } from "./paused-account-usage-recheck.js";
import { routerBackgroundSyncJob } from "./router-panel/background-sync.js";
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

export const PENDING_CONNECTIONS_SWEEP_INTERVAL_MS = 2 * 60_000;

export function pendingConnectionsSweepJob(
  sweep: () => Promise<number>,
  onError?: (err: unknown) => void,
): MaintenanceJob {
  return {
    name: "pending-connections-sweep",
    label: "Pending connection cleanup",
    description: "Revokes and deletes unfinished sign-in connections whose 10-minute confirmation window has expired.",
    intervalMs: PENDING_CONNECTIONS_SWEEP_INTERVAL_MS,
    initialDelayMs: 0,
    run: async () => {
      await sweep();
    },
    ...(onError ? { onError } : {}),
  };
}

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
  /** Sweeps expired pending brokered connections (10-minute confirmation window) at startup and every 2 minutes. */
  sweepExpiredPendingConnections?: () => Promise<number>;
}): {
  tickInterval: ReturnType<typeof setInterval>;
  /**
   * Every maintenance job below, on one sequential scheduler. Its `stop()` is
   * the teardown, and its `tasks` answer the `maintenance.tasks.*` methods.
   */
  maintenance: MaintenanceScheduler;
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
  // The keepalive tick stays on its own timer, outside the maintenance scheduler
  // below: it is a liveness broadcast, not maintenance. Clients derive their
  // dead-connection timeout from its period (`tickIntervalMs * 2`, advertised in
  // the hello policy), so a tick queued behind a slow health probe or a long
  // media sweep would read to every connected client as a dead gateway. Its own
  // cost is one small broadcast. It still goes through the periodic seam, so a
  // block on its cadence names it.
  const tickInterval = startPeriodicTask({
    name: "gateway-keepalive-broadcast",
    intervalMs: TICK_INTERVAL_MS,
    run: () => {
      const payload = { ts: Date.now() };
      params.broadcast("tick", payload, { dropIfSlow: true });
      params.nodeSendToAllSubscribed("tick", payload);
    },
  });

  // Every maintenance job runs on one sequential scheduler (#13): one timer, one
  // job at a time, never two in the same tick. They used to own a `setInterval`
  // each, created in the same tick at boot, so they coincided at every multiple
  // of the LCM of their periods and their costs landed on the loop as one
  // stall. Each job keeps the interval it had. A job with `initialDelayMs: 0`
  // used to be called once directly at boot as well; it now makes that first
  // run through the queue, in declaration order.
  const jobs: MaintenanceJob[] = [];

  // periodic health refresh to keep cached snapshot warm, every five minutes
  // (operator, 2026-10-18). The first run, at start, primes the cache so the
  // first client gets a snapshot without waiting. The `health` RPC serves the
  // cache for one period of this job (HEALTH_REFRESH_INTERVAL_MS).
  let healthRefreshRuns = 0;
  jobs.push({
    name: "gateway-health-refresh",
    // Issue #69 calls this "the channel and provider health check", but it checks
    // no model provider: the snapshot is channel probes plus agent and session
    // summaries (commands/health.ts), and provider sign-ins are the separate,
    // pausable "Sign-in token check". The label says what the task does.
    label: "Channel health check",
    description:
      "Probes every connected channel account and refreshes the health that clients are shown for channels, agents and sessions.",
    // Not pausable (#69): the channel probes run inside this refresh, and the
    // health every client is sent on connect and by broadcast is the snapshot
    // it keeps, so a pause would leave all of them showing stale health with
    // nothing to say why. The operator can still run it now.
    pausable: false,
    intervalMs: HEALTH_REFRESH_INTERVAL_MS,
    initialDelayMs: 0,
    run: () => {
      healthRefreshRuns += 1;
      return params.refreshGatewayHealthSnapshot({ probe: true });
    },
    onError: (err) =>
      params.logHealth.error(`${healthRefreshRuns === 1 ? "initial refresh" : "refresh"} failed: ${formatError(err)}`),
  });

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
  jobs.push({
    name: "gateway-dedupe-sweep",
    label: "Request and reply cleanup",
    description:
      "Forgets old duplicate-request records, stops replies that have run past their time limit, and frees what finished replies left behind.",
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

  jobs.push({
    name: "routing-store-maintenance",
    label: "Model routing cleanup",
    description:
      "Removes expired voice activations, routes for deleted chats and old unavailable marks from the model routing store.",
    intervalMs: 6 * 60 * 60_000,
    run: runRoutingMaintenance,
    onError: (err) => params.logHealth.error(`routing maintenance failed: ${formatError(err)}`),
  });

  // No in-flight guard of its own any more: the scheduler never starts a job
  // while its previous run is still going. A failure goes to the scheduler,
  // which counts it on Background Tasks (#69), and to onError, which writes the
  // line this sweep has always written.
  const runTempCleanup = (): Promise<void> =>
    reapStaleManagedTempEntries().then((result) => {
      if (result.failed > 0) {
        params.logHealth.error(
          `managed temp cleanup skipped ${result.failed} entr${result.failed === 1 ? "y" : "ies"} after filesystem errors`,
        );
      }
    });

  jobs.push({
    name: "managed-temp-sweep",
    label: "Temporary file cleanup",
    description: "Deletes old temporary files the runtime made and no longer needs.",
    intervalMs: MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS,
    initialDelayMs: 0,
    run: runTempCleanup,
    onError: (err) => params.logHealth.error(`managed temp cleanup failed: ${formatError(err)}`),
  });

  // `player-one-vault file` puts a key in an owner-only file for one command's
  // life and removes it when the command ends. A launcher that is killed (SIGKILL,
  // the out-of-memory killer, a gateway or container restart) removes nothing, so
  // the key would stay in the temp directory until the machine rebooted. Boot is
  // the moment that matters most, since a restart is what kills launchers; the
  // period is short because a key should not outlive its launcher by long. A
  // directory whose launcher is still running is left alone. A failure to remove
  // one is thrown on to the scheduler, so Background Tasks shows it.
  const runVaultMaterialCleanup = async (): Promise<void> => {
    const result = await sweepStaleVaultMaterialDirs();
    if (result.failed > 0) {
      throw new Error(`could not remove stale key-file directories (${result.failed})`);
    }
  };

  jobs.push({
    name: "vault-material-sweep",
    label: "Vault key file cleanup",
    description:
      "Removes key files that the Vault launcher left in the temporary directory when it was killed before it could clean up. Only a directory no running process uses, at most 50 a run. Set PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP=1 to turn it off.",
    intervalMs: VAULT_MATERIAL_SWEEP_INTERVAL_MS,
    initialDelayMs: 0,
    run: runVaultMaterialCleanup,
    onError: (err) => params.logHealth.error(`vault key file cleanup failed: ${formatError(err)}`),
  });

  // Per-call usage rows age out on a rolling window; the permanent daily
  // rollups beside them are never pruned, so spend history does not shrink --
  // only the ability to inspect individual calls does. Deletes run in batches
  // so this never holds the usage.db write lock against a live call.
  // A failure is thrown on to the scheduler, as the temp sweep's is.
  const runUsageRetention = (): void => {
    const pruned = pruneUsageEvents();
    if (pruned.deletedByCeiling > 0) {
      params.logHealth.error(
        `usage retention dropped ${pruned.deletedByCeiling} row(s) at the event ceiling; per-call history is shorter than the retention window`,
      );
    }
  };
  jobs.push({
    name: "usage-retention-prune",
    label: "Usage history pruning",
    description: "Deletes per-call usage records older than the retention period. Daily spending totals are kept.",
    intervalMs: 60 * 60_000,
    initialDelayMs: 0,
    run: runUsageRetention,
    onError: (err) => params.logHealth.error(`usage retention failed: ${formatError(err)}`),
  });

  // The orphan chat-index sweep used to run only from inside readHistoryPage,
  // so it fired exactly as often as somebody opened a chat -- and never at all
  // on a tenant where nobody did, while stale rows kept arriving. Its batch and
  // interval were dials on a machine that was switched off. A timer gives it a
  // trigger that does not depend on anyone being logged in; the read-driven one
  // stays, because it is free clearance wherever the box is already busy. The
  // sweep hands back its pass, so the queue holds for it (up to the ceiling) and
  // never starts the sweep over a pass still going. Every run, scheduled or Run
  // now, makes a pass of its own: the minute the sweep keeps between passes holds
  // back only history reads, so a run is never skipped because a read just made
  // a pass. A pass that fails says so on Background Tasks.
  jobs.push({
    name: "chat-index-orphan-sweep",
    label: "Chat index cleanup",
    description: "Removes chat history index entries whose chat no longer exists.",
    intervalMs: ORPHAN_INDEX_SWEEP_INTERVAL_MS,
    run: () => runOrphanIndexSweep(),
  });

  // "Search chats by meaning" (search/chat-meaning/): while it is on, each run embeds a small batch of chat titles
  // and summaries not yet embedded, newest first; while it is off, a run reads the switch and returns. A run stays
  // inside its own deadline, below the queue's ceiling, and a failure shows here and on the switch's card.
  jobs.push({
    name: "chat-meaning-backfill",
    label: "Chat meaning search",
    description:
      "While Search chats by meaning is on, embeds the titles and summaries of chats that are not embedded yet, newest first.",
    intervalMs: CHAT_MEANING_BACKFILL_INTERVAL_MS,
    // The operator's own index of the install's chats, for no turn (T-1207).
    run: () => runOutsideAnyTurn(() => runScheduledChatMeaningRound(productionChatMeaningDeps)),
  });

  // A coding harness that died without anyone knowing, or waited for an account
  // limit to reset, is found and sent on again once (`gateway/harness-heartbeat.ts`).
  // The first run is a full interval after boot, so boot recovery comes first.
  jobs.push(harnessHeartbeatJob());

  // Connected CLIProxyAPI routers get one low-rate management read every 10 minutes
  // (`gateway/router-panel/background-sync.ts`), so idle installs catch accounts
  // added outside Arc's panel, and one a minute for ten minutes after a start, when
  // a router may still serve its built-in list. Boot discovery makes the first read.
  jobs.push(routerBackgroundSyncJob());

  // Accounts resting in a long pause get bounded periodic usage checks
  // (`gateway/paused-account-usage-recheck.ts`), lifting a pause early once a fresh
  // reading proves room has returned while keeping every provider usage floor and backoff.
  jobs.push(pausedAccountUsageRecheckJob());

  if (params.sweepExpiredPendingConnections) {
    jobs.push(
      pendingConnectionsSweepJob(params.sweepExpiredPendingConnections, (err) =>
        params.logHealth.error(`pending connection cleanup failed: ${formatError(err)}`),
      ),
    );
  }

  const mediaCleanupTtlMs = params.mediaCleanupTtlMs;
  // The media directory is the gateway's in this process, with or without a
  // TTL: with one, the job below sweeps it; without, the gateway deletes no
  // media by age. The standalone media host reads this and leaves the sweep to
  // the gateway: its cleanup timer stands down and a save skips its sweep,
  // where either would otherwise delete gateway media after two minutes, long
  // before media.ttlHours, and sweep what this job already sweeps.
  markGatewayMediaRetention({ ttlMs: typeof mediaCleanupTtlMs === "number" ? mediaCleanupTtlMs : null });
  if (typeof mediaCleanupTtlMs === "number") {
    // Like the temp sweep, no in-flight guard: the scheduler never starts a job
    // over its own run, and a failure is thrown on to it.
    const runMediaCleanup = (): Promise<void> =>
      cleanOldMedia(mediaCleanupTtlMs, {
        recursive: true,
        pruneEmptyDirs: true,
      });

    jobs.push({
      name: "media-cleanup",
      label: "Media cleanup",
      description: "Deletes stored media files older than the retention time set in the configuration.",
      intervalMs: 60 * 60_000,
      initialDelayMs: 0,
      run: runMediaCleanup,
      onError: (err) => params.logHealth.error(`media cleanup failed: ${formatError(err)}`),
    });
  }

  // Jobs that start outside this function (a plugin service's start(), a boot
  // module, a feature armed on first use) join this same scheduler through
  // registerMaintenanceJob: the ones registered before now join it here, the
  // rest as they register.
  return { tickInterval, maintenance: startMaintenanceScheduler({ jobs, acceptRegistrations: true }) };
}
