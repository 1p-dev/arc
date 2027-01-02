import crypto from "node:crypto";
import { getShellConfig } from "../../agents/shell-utils.js";
import { isValidExecScopeUnitName, stopExecSystemdScope } from "../../infra/exec-systemd-scope.js";
import { maskSecretShapes } from "../../infra/redact-command-text.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createGuardedTreeSampler, type GuardedTreeSample, type TreeMemoryMeasure } from "../process-tree-memory.js";
import { createChildAdapter } from "./adapters/child.js";
import { createPtyAdapter } from "./adapters/pty.js";
import { createRunRegistry } from "./registry.js";
import type { ManagedRun, ProcessSupervisor, RunExit, RunRecord, SpawnInput, TerminationReason } from "./types.js";

const log = createSubsystemLogger("process/supervisor");

type ActiveRun = {
  run: ManagedRun;
  scopeKey?: string;
  systemdScopeUnit?: string;
  stopByScopeUnit?: () => Promise<boolean>;
};

function clampTimeout(value?: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.floor(value));
}

function isTimeoutReason(reason: TerminationReason) {
  return reason === "overall-timeout" || reason === "no-output-timeout";
}

const LOGGED_COMMAND_CHARS = 60;

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)}MiB`;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * The command as a stop line shows it: secrets masked over the whole text
 * first, so a value cut at the boundary is still recognised, then the start.
 */
function commandForLog(commandLabel: string | undefined): string {
  if (!commandLabel) {
    return '""';
  }
  const masked = maskSecretShapes(commandLabel);
  const start = masked.length > LOGGED_COMMAND_CHARS ? `${masked.slice(0, LOGGED_COMMAND_CHARS)}…` : masked;
  return JSON.stringify(start);
}

export function createProcessSupervisor(options?: {
  /** Injected in tests; the guard reads the tree through `createGuardedTreeSampler`. */
  measureTreeMemory?: TreeMemoryMeasure;
}): ProcessSupervisor {
  const registry = createRunRegistry();
  const active = new Map<string, ActiveRun>();

  const cancel = (runId: string, reason: TerminationReason = "manual-cancel") => {
    const current = active.get(runId);
    if (!current) {
      return;
    }
    registry.updateState(runId, "exiting", {
      terminationReason: reason,
    });
    current.run.cancel(reason);
  };

  const cancelScope = (scopeKey: string, reason: TerminationReason = "manual-cancel") => {
    if (!scopeKey.trim()) {
      return;
    }
    for (const [runId, run] of active.entries()) {
      if (run.scopeKey !== scopeKey) {
        continue;
      }
      cancel(runId, reason);
    }
  };

  const cancelAll = (reason: TerminationReason = "manual-cancel") => {
    for (const runId of active.keys()) {
      cancel(runId, reason);
    }
  };

  const stopScopedRuns = async (opts?: { waitMs?: number }): Promise<string[]> => {
    const waitMs = Math.max(0, Math.floor(opts?.waitMs ?? 2_000));
    const entries: Array<{ scopeUnit: string; stop: () => Promise<boolean> }> = [];
    for (const entry of active.values()) {
      if (entry.systemdScopeUnit && entry.stopByScopeUnit) {
        entries.push({ scopeUnit: entry.systemdScopeUnit, stop: entry.stopByScopeUnit });
      }
    }
    if (entries.length === 0) {
      return [];
    }
    const stopAll = Promise.allSettled(entries.map((entry) => entry.stop()));
    if (waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          stopAll,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }
    return entries.map((entry) => entry.scopeUnit);
  };

  const spawn = async (input: SpawnInput): Promise<ManagedRun> => {
    const runId = input.runId?.trim() || crypto.randomUUID();
    if (input.replaceExistingScope && input.scopeKey?.trim()) {
      cancelScope(input.scopeKey, "manual-cancel");
    }
    const startedAtMs = Date.now();
    const validScopeUnit = isValidExecScopeUnitName(input.systemdScopeUnit) ? input.systemdScopeUnit : undefined;
    const stopScope = input.stopSystemdScope ?? stopExecSystemdScope;
    const record: RunRecord = {
      runId,
      sessionId: input.sessionId,
      backendId: input.backendId,
      scopeKey: input.scopeKey?.trim() || undefined,
      commandLabel: input.commandLabel?.trim() || undefined,
      ...(validScopeUnit ? { systemdScopeUnit: validScopeUnit } : {}),
      memoryLimitBytes: clampTimeout(input.memoryLimitBytes),
      state: "starting",
      startedAtMs,
      lastOutputAtMs: startedAtMs,
      createdAtMs: startedAtMs,
      updatedAtMs: startedAtMs,
    };
    registry.add(record);

    let forcedReason: TerminationReason | null = null;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timeoutTimer: NodeJS.Timeout | null = null;
    let noOutputTimer: NodeJS.Timeout | null = null;
    let memoryTimer: NodeJS.Timeout | null = null;
    let peakMemoryBytes = 0;
    const captureOutput = input.captureOutput !== false;

    const overallTimeoutMs = clampTimeout(input.timeoutMs);
    const noOutputTimeoutMs = clampTimeout(input.noOutputTimeoutMs);
    const memoryLimitBytes = clampTimeout(input.memoryLimitBytes);
    const memorySampleIntervalMs = clampTimeout(input.memorySampleIntervalMs) ?? 500;

    const setForcedReason = (reason: TerminationReason) => {
      if (settled || forcedReason) {
        return;
      }
      forcedReason = reason;
      registry.updateState(runId, "exiting", { terminationReason: reason });
      try {
        input.onCancel?.(reason);
      } catch {
        // Cancellation listeners must not block process teardown.
      }
    };

    let cancelAdapter: ((reason: TerminationReason) => void) | null = null;
    let childPid: number | undefined;
    let lastOutputAtMs = startedAtMs;

    // One line per stop the runtime makes, because the command only ever sees
    // the signal (the tree kill sends SIGTERM first whoever asked for it), and
    // until #811 the memory guard left no trace at all.
    const logForcedStop = (reason: TerminationReason, measured: string | undefined) => {
      const now = Date.now();
      const line =
        `stopped command: reason=${reason} runId=${runId} sessionId=${input.sessionId} ` +
        `pid=${childPid ?? "n/a"} elapsed=${formatSeconds(now - startedAtMs)}` +
        (measured ? ` ${measured}` : "") +
        ` command=${commandForLog(input.commandLabel)}`;
      if (reason === "manual-cancel") {
        log.info(line);
      } else {
        log.warn(line);
      }
    };

    const describeLimit = (reason: TerminationReason, sample?: GuardedTreeSample): string | undefined => {
      const now = Date.now();
      if (reason === "memory-limit" && memoryLimitBytes && sample) {
        const fallback = sample.proportional?.rssFallbackCount
          ? ` rssFallback=${sample.proportional.rssFallbackCount}/${sample.processCount}`
          : "";
        return (
          `measured=${formatMiB(sample.bytes)}${sample.proportional ? "(pss)" : "(rss)"} ` +
          `limit=${formatMiB(memoryLimitBytes)} rss=${formatMiB(sample.rssBytes)} ` +
          `processes=${sample.processCount}${fallback}`
        );
      }
      // The elapsed time already on the line is the measured value here.
      if (reason === "overall-timeout" && overallTimeoutMs) {
        return `limit=${formatSeconds(overallTimeoutMs)}`;
      }
      if (reason === "no-output-timeout" && noOutputTimeoutMs) {
        return `silent=${formatSeconds(now - lastOutputAtMs)} limit=${formatSeconds(noOutputTimeoutMs)}`;
      }
      return undefined;
    };

    const requestCancel = (reason: TerminationReason, sample?: GuardedTreeSample) => {
      if (!settled && !forcedReason) {
        logForcedStop(reason, describeLimit(reason, sample));
      }
      setForcedReason(reason);
      cancelAdapter?.(reason);
    };

    const touchOutput = () => {
      lastOutputAtMs = Date.now();
      registry.touchOutput(runId);
      if (!noOutputTimeoutMs || settled) {
        return;
      }
      if (noOutputTimer) {
        clearTimeout(noOutputTimer);
      }
      noOutputTimer = setTimeout(() => {
        requestCancel("no-output-timeout");
      }, noOutputTimeoutMs);
    };

    try {
      if (input.mode === "child" && input.argv.length === 0) {
        throw new Error("spawn argv cannot be empty");
      }
      if (input.mode === "pty" && input.onStdoutBytes) {
        // A terminal merges stderr into stdout and rewrites line endings, so
        // there are no stdout bytes to hand over. Refused before anything runs.
        throw new Error("stdout bytes are not available from a PTY run");
      }
      const adapter =
        input.mode === "pty"
          ? await (async () => {
              const ptyCommand = input.ptyCommand.trim();
              if (!ptyCommand) {
                throw new Error("PTY command cannot be empty");
              }
              if (input.ptyArgv && input.ptyArgv.length > 0) {
                const [ptyExecutable, ...ptyArgs] = input.ptyArgv;
                if (ptyExecutable) {
                  return await createPtyAdapter({
                    shell: ptyExecutable,
                    args: ptyArgs,
                    cwd: input.cwd,
                    env: input.env,
                  });
                }
              }
              const { shell, args: shellArgs } = getShellConfig();
              return await createPtyAdapter({
                shell,
                args: [...shellArgs, ptyCommand],
                cwd: input.cwd,
                env: input.env,
              });
            })()
          : await createChildAdapter({
              argv: input.argv,
              cwd: input.cwd,
              env: input.env,
              windowsVerbatimArguments: input.windowsVerbatimArguments,
              input: input.input,
              stdinMode: input.stdinMode,
            });

      childPid = adapter.pid;
      registry.updateState(runId, "running", {
        pid: adapter.pid,
        processGroupId: adapter.processGroupId,
      });

      const clearTimers = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (noOutputTimer) {
          clearTimeout(noOutputTimer);
          noOutputTimer = null;
        }
        if (memoryTimer) {
          clearInterval(memoryTimer);
          memoryTimer = null;
        }
      };

      cancelAdapter = (_reason: TerminationReason) => {
        if (settled) {
          return;
        }
        adapter.kill("SIGKILL");
        if (validScopeUnit) {
          void stopScope(validScopeUnit).catch(() => false);
        }
      };

      const stopByScopeUnit = validScopeUnit
        ? async (): Promise<boolean> => {
            if (settled) {
              return true;
            }
            if (!forcedReason) {
              logForcedStop("manual-cancel", `scope=${validScopeUnit}`);
            }
            setForcedReason("manual-cancel");
            // Stop strictly by systemd scope unit (never by PID/PGID) so any
            // nested scope such as `ops-scope.sh` (`ops-*.scope`) that moved
            // out of this unit survives gateway shutdown untouched.
            return await stopScope(validScopeUnit).catch(() => false);
          }
        : undefined;

      if (overallTimeoutMs) {
        timeoutTimer = setTimeout(() => {
          requestCancel("overall-timeout");
        }, overallTimeoutMs);
      }
      if (noOutputTimeoutMs) {
        noOutputTimer = setTimeout(() => {
          requestCancel("no-output-timeout");
        }, noOutputTimeoutMs);
      }
      if (memoryLimitBytes && adapter.pid) {
        const sampleTree = createGuardedTreeSampler({
          limitBytes: memoryLimitBytes,
          ...(options?.measureTreeMemory ? { measure: options.measureTreeMemory } : {}),
        });
        const sampleMemory = () => {
          if (settled || !adapter.pid) {
            return;
          }
          try {
            const sample = sampleTree(adapter.pid);
            if (!sample) {
              return;
            }
            const bytes = sample.bytes;
            peakMemoryBytes = Math.max(peakMemoryBytes, bytes);
            if (bytes > memoryLimitBytes) {
              if (memoryTimer) {
                clearInterval(memoryTimer);
                memoryTimer = null;
              }
              requestCancel("memory-limit", sample);
            }
          } catch (err) {
            log.debug(`memory sample failed: runId=${runId} reason=${String(err)}`);
          }
        };
        sampleMemory();
        if (!forcedReason) {
          memoryTimer = setInterval(sampleMemory, memorySampleIntervalMs);
          memoryTimer.unref?.();
        }
      }

      adapter.onStdout((chunk) => {
        if (captureOutput) {
          stdout += chunk;
        }
        input.onStdout?.(chunk);
        touchOutput();
      });
      if (input.onStdoutBytes) {
        adapter.onStdoutBytes?.(input.onStdoutBytes);
      }
      adapter.onStderr((chunk) => {
        if (captureOutput) {
          stderr += chunk;
        }
        input.onStderr?.(chunk);
        touchOutput();
      });

      const waitPromise = (async (): Promise<RunExit> => {
        const result = await adapter.wait();
        if (settled) {
          return {
            reason: forcedReason ?? "exit",
            exitCode: forcedReason ? null : result.code,
            exitSignal: result.signal,
            durationMs: Date.now() - startedAtMs,
            stdout,
            stderr,
            timedOut: isTimeoutReason(forcedReason ?? "exit"),
            noOutputTimedOut: forcedReason === "no-output-timeout",
            memoryLimitBytes,
            peakMemoryBytes: peakMemoryBytes || undefined,
          };
        }
        settled = true;
        clearTimers();
        adapter.dispose();
        active.delete(runId);

        const reason: TerminationReason =
          forcedReason ?? (result.signal != null ? ("signal" as const) : ("exit" as const));
        const exit: RunExit = {
          reason,
          // A shell/OS code produced by our forced kill is not the command's
          // exit code. Keep the established timeout/cancel contract honest.
          exitCode: forcedReason ? null : result.code,
          exitSignal: result.signal,
          durationMs: Date.now() - startedAtMs,
          stdout,
          stderr,
          timedOut: isTimeoutReason(forcedReason ?? reason),
          noOutputTimedOut: forcedReason === "no-output-timeout",
          memoryLimitBytes,
          peakMemoryBytes: peakMemoryBytes || undefined,
        };
        registry.finalize(runId, {
          reason: exit.reason,
          exitCode: exit.exitCode,
          exitSignal: exit.exitSignal,
        });
        return exit;
      })().catch((err) => {
        if (!settled) {
          settled = true;
          clearTimers();
          active.delete(runId);
          adapter.dispose();
          registry.finalize(runId, {
            reason: "spawn-error",
            exitCode: null,
            exitSignal: null,
          });
        }
        throw err;
      });

      const managedRun: ManagedRun = {
        runId,
        pid: adapter.pid,
        processGroupId: adapter.processGroupId,
        startedAtMs,
        stdin: adapter.stdin,
        wait: async () => await waitPromise,
        cancel: (reason = "manual-cancel") => {
          requestCancel(reason);
        },
      };

      active.set(runId, {
        run: managedRun,
        scopeKey: input.scopeKey?.trim() || undefined,
        ...(validScopeUnit ? { systemdScopeUnit: validScopeUnit, stopByScopeUnit } : {}),
      });
      return managedRun;
    } catch (err) {
      registry.finalize(runId, {
        reason: "spawn-error",
        exitCode: null,
        exitSignal: null,
      });
      log.warn(`spawn failed: runId=${runId} reason=${String(err)}`);
      throw err;
    }
  };

  return {
    spawn,
    cancel,
    cancelScope,
    cancelAll,
    stopScopedRuns,
    reconcileOrphans: async () => {
      // Deliberate no-op: this supervisor uses in-memory ownership only.
      // Active runs are not recovered after process restart in the current model.
    },
    getRecord: (runId: string) => registry.get(runId),
    listRecords: () => registry.list(),
  };
}
