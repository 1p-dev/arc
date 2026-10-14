const SUPERVISOR_HINTS = {
  launchd: ["LAUNCH_JOB_LABEL", "LAUNCH_JOB_NAME", "XPC_SERVICE_NAME", "PLAYER_ONE_LAUNCHD_LABEL"],
  systemd: ["PLAYER_ONE_SYSTEMD_UNIT", "INVOCATION_ID", "SYSTEMD_EXEC_PID", "JOURNAL_STREAM"],
  schtasks: ["PLAYER_ONE_WINDOWS_TASK_NAME"],
} as const;

export const SUPERVISOR_HINT_ENV_VARS = [
  ...SUPERVISOR_HINTS.launchd,
  ...SUPERVISOR_HINTS.systemd,
  ...SUPERVISOR_HINTS.schtasks,
  "PLAYER_ONE_SERVICE_MARKER",
  "PLAYER_ONE_SERVICE_KIND",
] as const;

export type RespawnSupervisor = "launchd" | "systemd" | "schtasks";

function hasAnyHint(env: NodeJS.ProcessEnv, keys: readonly string[]): boolean {
  return keys.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
}

export function detectRespawnSupervisor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): RespawnSupervisor | null {
  if (platform === "darwin") {
    return hasAnyHint(env, SUPERVISOR_HINTS.launchd) ? "launchd" : null;
  }
  if (platform === "linux") {
    return hasAnyHint(env, SUPERVISOR_HINTS.systemd) ? "systemd" : null;
  }
  if (platform === "win32") {
    if (hasAnyHint(env, SUPERVISOR_HINTS.schtasks)) {
      return "schtasks";
    }
    const marker = env.PLAYER_ONE_SERVICE_MARKER?.trim();
    const serviceKind = env.PLAYER_ONE_SERVICE_KIND?.trim();
    return marker && serviceKind === "gateway" ? "schtasks" : null;
  }
  return null;
}

/**
 * Crash-only policy for failed in-process restarts (#416, decided 2026-08-18).
 * Degradable subsystem failures (channels, discovery, tailscale, plugins) are
 * caught inside startup and log-and-continue, so an error that escapes
 * startGatewayServer means the boot could not produce a working runtime:
 * startup has no rollback handle, and a partially-started process serving
 * traffic is the #393/#394 zombie. Under a supervisor (Kubernetes injects
 * KUBERNETES_SERVICE_HOST; the tenant wrapper sets PLAYER_ONE_SUPERVISED=1)
 * the process terminates with one SEVERE log line and lets the supervisor
 * relaunch a clean cold boot — a failure that is deterministic on cold boot
 * would already crash first starts today, so this creates no new crash
 * class; restart-only failures heal on the relaunch. Unsupervised installs
 * keep the stay-alive policy (#35862, macOS TCC).
 *
 * The same test answers whether ending this process gets a fresh one: in a
 * tenant container the process relaunches only because its container
 * restarts (`ops/deploy/start.sh` exits when Node does).
 */
export function isSupervisedGatewayEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.KUBERNETES_SERVICE_HOST) || env.PLAYER_ONE_SUPERVISED === "1";
}
