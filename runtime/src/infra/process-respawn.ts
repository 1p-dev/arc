import { spawn } from "node:child_process";
import { scheduleDetachedLaunchdRestartHandoff } from "../daemon/launchd-restart-handoff.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { triggerPlayerOneRestart } from "./restart.js";
import { detectRespawnSupervisor, isSupervisedGatewayEnvironment } from "./supervisor-markers.js";

type RespawnMode = "spawned" | "supervised" | "disabled" | "failed";

export type GatewayRespawnResult = {
  mode: RespawnMode;
  pid?: number;
  detail?: string;
};

function isTruthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/**
 * A restart that must end this process, recorded by whoever needs it.
 *
 * An in-process restart keeps every module-level handle, SQLite connections
 * included, which is what a full backup restore must not do: its boot step
 * replaces database files and the live config before any store opens. In a
 * tenant container `PLAYER_ONE_NO_RESPAWN=1` makes every restart in-process, and
 * `ops/deploy/start.sh` does not relaunch Node, so the only fresh process
 * there is the one a container restart brings. One box per process.
 */
interface FreshProcessSlot {
  reason: string | null;
}

const FRESH_PROCESS_SLOT = Symbol.for("player-one.infra.fresh-process-required");

function freshProcessSlot(): FreshProcessSlot {
  return resolveGlobalSingleton<FreshProcessSlot>(FRESH_PROCESS_SLOT, () => ({ reason: null }));
}

/** Asks that the next restart end this process rather than restart in place. */
export function requireFreshProcessOnRestart(reason: string): void {
  freshProcessSlot().reason = reason;
}

/** Test-only: forget a recorded requirement. */
export function clearFreshProcessRequirementForTests(): void {
  freshProcessSlot().reason = null;
}

/** Why the next restart must be a fresh process, or null. */
export function freshProcessRequiredReason(): string | null {
  return freshProcessSlot().reason;
}

/**
 * Whether a restart can end this process and get a fresh one: a service
 * supervisor, a detached respawn, or a supervised container that restarts when
 * Node exits. False only for an unsupervised run with respawn disabled.
 */
export function canRestartWithFreshProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isTruthy(env.PLAYER_ONE_NO_RESPAWN)) {
    return detectRespawnSupervisor(env) !== null || process.platform !== "win32";
  }
  return isSupervisedGatewayEnvironment(env);
}

/**
 * Attempt to restart this process with a fresh PID.
 * - supervised environments (launchd/systemd/schtasks): caller should exit and let supervisor restart
 * - PLAYER_ONE_NO_RESPAWN=1: caller should keep in-process restart behavior (platform-tests/dev), unless a
 *   fresh process was required and a container supervisor relaunches it: then the caller exits
 * - otherwise: spawn detached child with current argv/execArgv, then caller exits
 */
export function restartGatewayProcessWithFreshPid(): GatewayRespawnResult {
  if (isTruthy(process.env.PLAYER_ONE_NO_RESPAWN)) {
    const reason = freshProcessRequiredReason();
    if (reason && isSupervisedGatewayEnvironment(process.env)) {
      return { mode: "supervised", detail: `fresh process required (${reason}); the container restarts` };
    }
    return { mode: "disabled" };
  }
  const supervisor = detectRespawnSupervisor(process.env);
  if (supervisor) {
    // Hand off launchd restarts to a detached helper before exiting so config
    // reloads and SIGUSR1-driven restarts do not depend on exit/respawn timing.
    if (supervisor === "launchd") {
      const handoff = scheduleDetachedLaunchdRestartHandoff({
        env: process.env,
        mode: "start-after-exit",
        waitForPid: process.pid,
      });
      if (!handoff.ok) {
        return {
          mode: "supervised",
          detail: `launchd exit fallback (${handoff.detail ?? "restart handoff failed"})`,
        };
      }
      return {
        mode: "supervised",
        detail: `launchd restart handoff pid ${handoff.pid ?? "unknown"}`,
      };
    }
    if (supervisor === "schtasks") {
      const restart = triggerPlayerOneRestart();
      if (!restart.ok) {
        return {
          mode: "failed",
          detail: restart.detail ?? `${restart.method} restart failed`,
        };
      }
    }
    return { mode: "supervised" };
  }
  if (process.platform === "win32") {
    // Detached respawn is unsafe on Windows without an identified Scheduled Task:
    // the child becomes orphaned if the original process exits.
    return {
      mode: "disabled",
      detail: "win32: detached respawn unsupported without Scheduled Task markers",
    };
  }

  try {
    const args = [...process.execArgv, ...process.argv.slice(1)];
    const child = spawn(process.execPath, args, {
      env: process.env,
      detached: true,
      stdio: "inherit",
    });
    child.unref();
    return { mode: "spawned", pid: child.pid ?? undefined };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { mode: "failed", detail };
  }
}
