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
  const envLines = renderEnvLines(environment);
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
    // Keep service children in the same lifecycle so restarts do not leave
    // orphan ACP/runtime workers behind.
    "KillMode=control-group",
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
