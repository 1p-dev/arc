import type { ChannelId } from "../channels/plugins/types.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE,
  DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  describeChannelFailureKind,
  describeTerminalChannelRecovery,
  evaluateChannelHealth,
  isOperatorActionableChannelFailure,
  isTerminalChannelHealthState,
  resolveChannelRestartReason,
  type ChannelHealthPolicy,
} from "./channel-health-policy.js";
import { registerMaintenanceJob } from "./maintenance-scheduler.js";
import type { ChannelManager } from "./server-channels.js";

const log = createSubsystemLogger("gateway/health-monitor");

const DEFAULT_CHECK_INTERVAL_MS = 5 * 60_000;
const DEFAULT_MONITOR_STARTUP_GRACE_MS = 60_000;
const DEFAULT_COOLDOWN_CYCLES = 2;
const DEFAULT_MAX_RESTARTS_PER_HOUR = 10;
const DEFAULT_MAX_CONSECUTIVE_RESTARTS = 3;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;
const ONE_HOUR_MS = 60 * 60_000;
const CHANNEL_OWNED_RECOVERY_STATES = new Set(["connecting", "reconnecting", "cooldown"]);

/** The checks' job on the gateway's maintenance scheduler (#13). */
export const CHANNEL_HEALTH_MONITOR_JOB = "channel-health-monitor";

/**
 * What a check may take on top of the stop timeout before the scheduler reports
 * it and lets the other jobs run: a restart awaits the stop, up to that timeout,
 * and then the channel's start. The ceiling covers ONE restart per check.
 * Within it no other maintenance job runs, so a check that restarts one account
 * never shares a tick with the health refresh's probes. A check restarts its
 * accounts one after another, so one that restarts two or more can pass the
 * ceiling: the queue is then released while a later restart is still going, and
 * the refresh's probes may run beside it, though no second check starts until
 * this one ends.
 */
const CHANNEL_RESTART_START_ALLOWANCE_MS = 60_000;

type CurrentMonitor = { runCheck: () => Promise<void> };

/**
 * The checks run as ONE job, which calls whichever monitor is current: the last
 * one started and not stopped since. A config hot reload stops the monitor and
 * starts the next with the new interval, so the job is registered again with
 * each start and taken off by the current monitor's stop.
 */
type MonitorJobSlot = {
  current: CurrentMonitor | null;
  unregister: (() => void) | null;
};

const MONITOR_JOB_KEY = Symbol.for("player-one.gateway.channel-health-monitor-job");

function monitorJobSlot(): MonitorJobSlot {
  return resolveGlobalSingleton<MonitorJobSlot>(MONITOR_JOB_KEY, () => ({ current: null, unregister: null }));
}

/**
 * How long a connected channel can go without proven transport activity before
 * the health monitor treats it as a "stale socket" and triggers a restart.
 * Providers should only publish that timestamp from transport/heartbeat/poll
 * signals, not from ordinary app messages.
 */
export type ChannelHealthTimingPolicy = {
  monitorStartupGraceMs: number;
  channelConnectGraceMs: number;
  staleEventThresholdMs: number;
};

export type ChannelHealthMonitorDeps = {
  channelManager: ChannelManager;
  checkIntervalMs?: number;
  /** @deprecated use timing.monitorStartupGraceMs */
  startupGraceMs?: number;
  /** @deprecated use timing.channelConnectGraceMs */
  channelStartupGraceMs?: number;
  /** @deprecated use timing.staleEventThresholdMs */
  staleEventThresholdMs?: number;
  timing?: Partial<ChannelHealthTimingPolicy>;
  cooldownCycles?: number;
  maxRestartsPerHour?: number;
  maxConsecutiveRestarts?: number;
  stopTimeoutMs?: number;
  abortSignal?: AbortSignal;
};

export type ChannelHealthMonitor = {
  stop: () => void;
};

type RestartRecord = {
  consecutiveAttempts: number;
  nextAttemptAt: number;
  attemptsThisHour: { at: number }[];
  exhausted: boolean;
};

function resolveTimingPolicy(
  deps: Pick<ChannelHealthMonitorDeps, "startupGraceMs" | "channelStartupGraceMs" | "staleEventThresholdMs" | "timing">,
): ChannelHealthTimingPolicy {
  return {
    monitorStartupGraceMs:
      deps.timing?.monitorStartupGraceMs ?? deps.startupGraceMs ?? DEFAULT_MONITOR_STARTUP_GRACE_MS,
    channelConnectGraceMs:
      deps.timing?.channelConnectGraceMs ?? deps.channelStartupGraceMs ?? DEFAULT_CHANNEL_CONNECT_GRACE_MS,
    staleEventThresholdMs:
      deps.timing?.staleEventThresholdMs ?? deps.staleEventThresholdMs ?? DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  };
}

export function startChannelHealthMonitor(deps: ChannelHealthMonitorDeps): ChannelHealthMonitor {
  const {
    channelManager,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    cooldownCycles = DEFAULT_COOLDOWN_CYCLES,
    maxRestartsPerHour = DEFAULT_MAX_RESTARTS_PER_HOUR,
    maxConsecutiveRestarts = DEFAULT_MAX_CONSECUTIVE_RESTARTS,
    stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    abortSignal,
  } = deps;
  const timing = resolveTimingPolicy(deps);

  const baseCooldownMs = Math.max(0, cooldownCycles * checkIntervalMs);
  const consecutiveRestartLimit = Math.max(1, Math.trunc(maxConsecutiveRestarts));
  const restartRecords = new Map<string, RestartRecord>();
  // Accounts we've already logged a terminal-state skip for, so we warn once per
  // failure episode instead of every check cycle. Cleared when the account
  // recovers so a later terminal failure logs again.
  const terminalSkipLogged = new Set<string>();
  // Accounts we've already told the journal are past their restart budget but
  // are still being retried rather than parked. Same once-per-episode rule as
  // the terminal skip above, cleared the same way.
  const budgetBackoffLogged = new Set<string>();
  const startedAt = Date.now();
  let stopped = false;
  let checkInFlight = false;

  const rKey = (channelId: string, accountId: string) => `${channelId}:${accountId}`;

  /**
   * The account's own last error, appended to a "not auto-restarting" line.
   *
   * Without it the line names a health state and a recovery action and never
   * the cause: on mai on 2026-09-11 the email account's journal said only
   * "not auto-restarting (plugin-error); plugin or configuration fix required"
   * every five minutes, while the adapter knew perfectly well that the server
   * had refused the connect. The adapters that fill `lastError` write operator
   * text, not provider text, so this is safe to log.
   */
  function causeSuffix(lastError: unknown): string {
    return typeof lastError === "string" && lastError.trim() ? ` -- ${lastError.trim()}` : "";
  }

  function pruneOldAttempts(record: RestartRecord, now: number) {
    record.attemptsThisHour = record.attemptsThisHour.filter((attempt) => {
      return now - attempt.at < ONE_HOUR_MS;
    });
  }

  function resolveCooldownMs(attempt: number): number {
    if (baseCooldownMs <= 0) {
      return 0;
    }
    return Math.min(ONE_HOUR_MS, baseCooldownMs * 2 ** Math.max(0, attempt - 1));
  }

  async function runCheck() {
    if (stopped || checkInFlight) {
      return;
    }
    checkInFlight = true;

    try {
      const now = Date.now();
      if (now - startedAt < timing.monitorStartupGraceMs) {
        return;
      }

      let snapshot: ReturnType<ChannelManager["getRuntimeSnapshot"]>;
      try {
        snapshot = channelManager.getRuntimeSnapshot();
      } catch (err) {
        // Thrown on, so Background Tasks (#69) counts the check as failed; the
        // job's onError writes the line this has always written.
        throw new Error(`runtime snapshot failed: ${String(err)}`, { cause: err });
      }

      for (const [channelId, accounts] of Object.entries(snapshot.channelAccounts)) {
        if (!accounts) {
          continue;
        }
        for (const [accountId, status] of Object.entries(accounts)) {
          if (!status) {
            continue;
          }
          const channel = channelId as ChannelId;
          const key = rKey(channelId, accountId);
          if (!channelManager.isHealthMonitorEnabled(channel, accountId)) {
            restartRecords.delete(key);
            terminalSkipLogged.delete(key);
            budgetBackoffLogged.delete(key);
            continue;
          }
          if (channelManager.isManuallyStopped(channel, accountId)) {
            restartRecords.delete(key);
            terminalSkipLogged.delete(key);
            budgetBackoffLogged.delete(key);
            continue;
          }
          // The manager and some adapters own their retry schedule. Restarting
          // here would interrupt their backoff and reset the failure episode.
          if (status.restartPending === true) {
            continue;
          }
          if (
            status.running === true &&
            typeof status.healthState === "string" &&
            CHANNEL_OWNED_RECOVERY_STATES.has(status.healthState.trim().toLowerCase())
          ) {
            terminalSkipLogged.delete(key);
            budgetBackoffLogged.delete(key);
            continue;
          }
          // A terminal account cannot recover through a blind restart. Revoked
          // credentials need a re-link, while plugin errors and exhausted retry
          // episodes need an explicit start or a plugin/configuration fix.
          if (isTerminalChannelHealthState(status.healthState)) {
            if (!terminalSkipLogged.has(key)) {
              terminalSkipLogged.add(key);
              const recovery = describeTerminalChannelRecovery(status.healthState);
              log.warn?.(
                `[${channelId}:${accountId}] health-monitor: not auto-restarting (${status.healthState}); ${recovery}${causeSuffix(status.lastError)}`,
              );
            }
            continue;
          }
          const healthPolicy: ChannelHealthPolicy = {
            channelId,
            now,
            staleEventThresholdMs: timing.staleEventThresholdMs,
            channelConnectGraceMs: timing.channelConnectGraceMs,
          };
          const health = evaluateChannelHealth(status, healthPolicy);
          if (health.healthy) {
            terminalSkipLogged.delete(key);
            budgetBackoffLogged.delete(key);
            // Startup grace proves only that a start was attempted. Keep the
            // episode until the channel reports a genuinely healthy lifecycle.
            if (health.reason === "healthy" || health.reason === "unmanaged") {
              restartRecords.delete(key);
            }
            continue;
          }

          const reason = resolveChannelRestartReason(status, health);
          if (reason === "gave-up") {
            const record = restartRecords.get(key) ?? {
              consecutiveAttempts: 0,
              nextAttemptAt: 0,
              attemptsThisHour: [],
              exhausted: false,
            };
            const diagnostic =
              typeof status.lastError === "string" && status.lastError.trim()
                ? status.lastError
                : "channel manager exhausted automatic restart attempts";
            if (!record.exhausted) {
              channelManager.markChannelRestartExhausted(channel, accountId, diagnostic);
            }
            record.exhausted = true;
            restartRecords.set(key, record);
            if (!terminalSkipLogged.has(key)) {
              terminalSkipLogged.add(key);
              const recovery = describeTerminalChannelRecovery(CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE);
              log.warn?.(
                `[${channelId}:${accountId}] health-monitor: not auto-restarting (${CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE}, reason: gave-up); ${recovery}${causeSuffix(status.lastError)}`,
              );
            }
            continue;
          }
          terminalSkipLogged.delete(key);

          const record = restartRecords.get(key) ?? {
            consecutiveAttempts: 0,
            nextAttemptAt: 0,
            attemptsThisHour: [],
            exhausted: false,
          };

          if (record.exhausted) {
            continue;
          }
          if (record.consecutiveAttempts >= consecutiveRestartLimit) {
            if (isOperatorActionableChannelFailure(status)) {
              const diagnostic =
                typeof status.lastError === "string" && status.lastError.trim()
                  ? status.lastError
                  : `health monitor exhausted ${consecutiveRestartLimit} consecutive restart attempts (last reason: ${reason})`;
              record.exhausted = true;
              restartRecords.set(key, record);
              channelManager.markChannelRestartExhausted(channel, accountId, diagnostic);
              terminalSkipLogged.add(key);
              const recovery = describeTerminalChannelRecovery(CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE);
              log.warn?.(
                `[${channelId}:${accountId}] health-monitor: not auto-restarting (${CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE}, reason: ${reason}); ${recovery}${causeSuffix(status.lastError)}`,
              );
              continue;
            }
            // Only authentication and configuration park. Parking anything else
            // here undoes, one layer up, the rule 970d9ecd4 established inside
            // the channel: a transport drop or an unclassifiable refusal is the
            // provider's state at one moment, and the channel's own ladder is
            // still climbing. Widen the gap between attempts instead, say so
            // once, and keep trying.
            if (!budgetBackoffLogged.has(key)) {
              budgetBackoffLogged.add(key);
              const gapMinutes = Math.round(resolveCooldownMs(record.consecutiveAttempts + 1) / 60_000);
              log.warn?.(
                `[${channelId}:${accountId}] health-monitor: still ${reason} after ${consecutiveRestartLimit} restarts (failure kind: ${describeChannelFailureKind(status)}); retrying about every ${gapMinutes}m rather than parking${causeSuffix(status.lastError)}`,
              );
            }
          }
          if (now < record.nextAttemptAt) {
            continue;
          }
          pruneOldAttempts(record, now);
          if (record.attemptsThisHour.length >= maxRestartsPerHour) {
            log.warn?.(
              `[${channelId}:${accountId}] health-monitor: hit ${maxRestartsPerHour} restarts/hour limit, skipping`,
            );
            continue;
          }

          const attempt = record.consecutiveAttempts + 1;
          record.consecutiveAttempts = attempt;
          record.attemptsThisHour.push({ at: now });
          record.nextAttemptAt = now + resolveCooldownMs(attempt);
          restartRecords.set(key, record);

          log.info?.(
            `[${channelId}:${accountId}] health-monitor: restarting (reason: ${reason}, attempt: ${attempt}/${consecutiveRestartLimit})${causeSuffix(status.lastError)}`,
          );

          try {
            if (status.running) {
              try {
                // Stop waiting only: a stop is not abortable, so a late one may still land, and the
                // restart is refused rather than racing a duplicate channel task against it.
                await withTimeout(() => channelManager.stopChannel(channel, accountId), {
                  timeoutMs: stopTimeoutMs,
                  label: "health monitor stop",
                });
              } catch (err) {
                if (TimeoutError.is(err)) {
                  const diagnostic = `health monitor stop timed out after ${stopTimeoutMs}ms; refusing to start a duplicate channel task`;
                  record.exhausted = true;
                  channelManager.markChannelRestartExhausted(channel, accountId, diagnostic);
                  terminalSkipLogged.add(key);
                  log.error?.(
                    `[${channelId}:${accountId}] health-monitor: ${diagnostic} (reason: ${reason}, attempt: ${attempt}/${consecutiveRestartLimit})`,
                  );
                  continue;
                }
                throw err;
              }
            }
            await channelManager.startChannel(channel, accountId);
          } catch (err) {
            log.error?.(
              `[${channelId}:${accountId}] health-monitor: restart failed (reason: ${reason}, attempt: ${attempt}/${consecutiveRestartLimit}): ${String(err)}`,
            );
            if (attempt >= consecutiveRestartLimit && !record.exhausted && isOperatorActionableChannelFailure(status)) {
              const diagnostic = `health monitor exhausted ${consecutiveRestartLimit} consecutive restart attempts: ${String(err)}`;
              record.exhausted = true;
              channelManager.markChannelRestartExhausted(channel, accountId, diagnostic);
              terminalSkipLogged.add(key);
              log.warn?.(
                `[${channelId}:${accountId}] health-monitor: not auto-restarting (${CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE}, reason: ${reason}); ${describeTerminalChannelRecovery(CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE)}`,
              );
            }
          }
        }
      }
    } finally {
      checkInFlight = false;
    }
  }

  const self: CurrentMonitor = { runCheck };
  const slot = monitorJobSlot();

  function stop() {
    stopped = true;
    if (slot.current === self) {
      slot.current = null;
      slot.unregister?.();
      slot.unregister = null;
    }
  }

  if (abortSignal?.aborted) {
    stopped = true;
  } else {
    abortSignal?.addEventListener("abort", stop, { once: true });
    // This monitor becomes the current one, and the job is registered again
    // with its interval: the first check comes one interval after this start,
    // as when each monitor had its own timer. A monitor still current is
    // replaced; its job's run in flight finishes before the new job's first.
    slot.unregister?.();
    slot.unregister = null;
    slot.current = self;
    // Pausable (#69), unlike the health refresh. A check reads the runtime's
    // channel status, which the channel manager and the adapters write, and
    // restarts the accounts it finds stale or stopped. The one thing it writes
    // that others read is the restart-exhausted mark on an account it gives up
    // on. No channel probe and no provider readiness check depends on it
    // running, so a pause costs only the automatic restarts until it is
    // resumed, and the configuration can already turn it off
    // (`gateway.channelHealthCheckMinutes: 0`, or `healthMonitor.enabled` per
    // channel or account).
    try {
      slot.unregister = registerMaintenanceJob({
        name: CHANNEL_HEALTH_MONITOR_JOB,
        label: "Channel restart check",
        description:
          "Restarts channel connections that have stopped or gone quiet, within a limit on restarts per hour.",
        intervalMs: checkIntervalMs,
        ceilingMs: stopTimeoutMs + CHANNEL_RESTART_START_ALLOWANCE_MS,
        run: () => slot.current?.runCheck(),
        onError: (err) => log.error?.(`health-monitor: ${err instanceof Error ? err.message : String(err)}`),
      });
      log.info?.(
        `started (interval: ${Math.round(checkIntervalMs / 1000)}s, startup-grace: ${Math.round(timing.monitorStartupGraceMs / 1000)}s, channel-connect-grace: ${Math.round(timing.channelConnectGraceMs / 1000)}s)`,
      );
    } catch (err) {
      // The boot and a config hot reload start the monitor: a refused
      // registration costs the checks and says so, never the gateway.
      slot.current = null;
      log.error?.(`not started: ${String(err)}`);
    }
  }

  return { stop };
}
