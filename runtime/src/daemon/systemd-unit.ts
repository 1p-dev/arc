import { isVaultKeyMaterialEnvironmentVariable } from "../vault/env-security.js";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import type { GatewayServiceRenderArgs } from "./service-types.js";

const SYSTEMD_LINE_BREAKS = /[\r\n]/;

/**
 * The memory limit every generated unit carries (#814), as a share of the
 * host's physical memory: systemd resolves the percentage when it loads the
 * unit. The operator's decision is to keep 20% of the host back for the host
 * itself.
 *
 * Why the unit needs one at all: without it the service's cgroup reads
 * `memory.max = max`, so `CgroupReader.readMemory()` reports no limit, the
 * memory ceiling is null, exec admission fails open with no budget and the
 * per-command PSS guard never starts. With it, the gateway's own cgroup (the
 * one `/proc/self/cgroup` names) publishes the limit in bytes, and the resource
 * monitor, the memory ceiling and the exec budget all divide by it, exactly as
 * they do by the pod limit on Kubernetes.
 *
 * `MemoryHigh` sits below the hard limit so the kernel reclaims and throttles
 * before it has to OOM-kill. 75/80 is 0.9375 of the limit, above every line
 * Player One steers by (the pressure tracker's `critical` at 0.92 of the limit, and
 * the exec budget's reserve, which keeps admitted commands under 0.75 of it),
 * so the kernel only steps in once Player One's own response has not held.
 * `systemd-unit.memory.test.ts` pins that ordering.
 *
 * Override: systemd's own drop-in, never a Player One setting. `systemctl --user
 * set-property <unit> MemoryMax=... MemoryHigh=...` writes a drop-in that wins
 * over this file and survives a regenerated unit. The bare-metal deploy
 * (`scripts/deploy/remote/build-on-host.sh`) applies these same two values to
 * a unit that declares no `MemoryMax`; the test pins that copy to these.
 */
export const GATEWAY_SYSTEMD_MEMORY_MAX = "80%";
export const GATEWAY_SYSTEMD_MEMORY_HIGH = "75%";

/**
 * The glibc allocator settings the container image sets (Dockerfile, beside
 * MALLOC_ARENA_MAX): two arenas, and freed blocks of 128 KiB or more go back to
 * the system instead of staying in the process. Without them a bare-metal
 * gateway keeps its peak native memory for good. An operator's own value in
 * the unit's environment wins. The bare-metal deploy
 * (`scripts/deploy/remote/build-on-host.sh`) adds the same values as a drop-in
 * to a unit that declares none; systemd-unit.malloc.test.ts pins that copy.
 */
export const GATEWAY_SYSTEMD_MALLOC_ENV: Readonly<Record<string, string>> = {
  MALLOC_ARENA_MAX: "2",
  MALLOC_TRIM_THRESHOLD_: "131072",
  MALLOC_MMAP_THRESHOLD_: "131072",
};

/**
 * Send SIGTERM only to the main gateway process on stop/restart so supervised
 * hosted apps (such as a local router) stay alive through the turn drain and
 * are torn down cleanly in server-close.ts; systemd still sends SIGKILL to any
 * remaining cgroup children once the main process exits (including crashes or
 * SIGKILL) or TimeoutStopSec expires. The bare-metal deploy
 * (`scripts/deploy/remote/build-on-host.sh`) applies the same setting as a
 * drop-in to existing KillMode=control-group units; systemd-unit.killmode.test.ts
 * pins that copy to this value.
 */
export const GATEWAY_SYSTEMD_KILL_MODE = "mixed";
export const GATEWAY_SYSTEMD_KILL_MODE_DROP_IN_NAME = "60-killmode-mixed.conf";

function assertNoSystemdLineBreaks(value: string, label: string): void {
  if (SYSTEMD_LINE_BREAKS.test(value)) {
    throw new Error(`${label} cannot contain CR or LF characters.`);
  }
}

function systemdEscapeArg(value: string): string {
  assertNoSystemdLineBreaks(value, "Systemd unit values");
  if (!/[\s"\\]/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"')}"`;
}

function renderEnvLines(env: Record<string, string | undefined> | undefined): string[] {
  if (!env) {
    return [];
  }
  const entries = Object.entries(env).filter(
    ([key, value]) => !isVaultKeyMaterialEnvironmentVariable(key) && typeof value === "string" && value.trim(),
  );
  if (entries.length === 0) {
    return [];
  }
  return entries.map(([key, value]) => {
    const rawValue = value ?? "";
    assertNoSystemdLineBreaks(key, "Systemd environment variable names");
    assertNoSystemdLineBreaks(rawValue, "Systemd environment variable values");
    return `Environment=${systemdEscapeArg(`${key}=${rawValue.trim()}`)}`;
  });
}

export function buildSystemdUnit({
  description,
  programArguments,
  workingDirectory,
  environment,
}: GatewayServiceRenderArgs): string {
  const execStart = programArguments.map(systemdEscapeArg).join(" ");
  const descriptionValue = description?.trim() || "Player One Gateway";
  assertNoSystemdLineBreaks(descriptionValue, "Systemd Description");
  const descriptionLine = `Description=${descriptionValue}`;
  const workingDirLine = workingDirectory ? `WorkingDirectory=${systemdEscapeArg(workingDirectory)}` : null;
  const envLines = renderEnvLines({ ...GATEWAY_SYSTEMD_MALLOC_ENV, ...environment });
  return [
    "[Unit]",
    descriptionLine,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${execStart}`,
    "Restart=always",
    "RestartSec=5",
    "TimeoutStopSec=30",
    "TimeoutStartSec=30",
    "SuccessExitStatus=0 143",
    // Send SIGTERM only to the main gateway process so supervised hosted apps
    // (such as a local router) stay alive through the turn drain and are torn
    // down cleanly in server-close.ts; systemd still SIGKILLs any remaining
    // cgroup children once the main process exits or TimeoutStopSec expires.
    `KillMode=${GATEWAY_SYSTEMD_KILL_MODE}`,
    // One cgroup limit for the service and every command it runs (#814).
    `MemoryHigh=${GATEWAY_SYSTEMD_MEMORY_HIGH}`,
    `MemoryMax=${GATEWAY_SYSTEMD_MEMORY_MAX}`,
    workingDirLine,
    ...envLines,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function parseSystemdExecStart(value: string): string[] {
  return splitArgsPreservingQuotes(value, { escapeMode: "backslash" });
}

export function parseSystemdEnvAssignment(raw: string): { key: string; value: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const unquoted = (() => {
    if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      return trimmed;
    }
    let out = "";
    let escapeNext = false;
    for (const ch of trimmed.slice(1, -1)) {
      if (escapeNext) {
        out += ch;
        escapeNext = false;
        continue;
      }
      if (ch === "\\\\") {
        escapeNext = true;
        continue;
      }
      out += ch;
    }
    return out;
  })();

  const eq = unquoted.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const key = unquoted.slice(0, eq).trim();
  if (!key) {
    return null;
  }
  const value = unquoted.slice(eq + 1);
  return { key, value };
}
