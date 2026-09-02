/**
 * The job sandbox, in prompt text and in command prefixes.
 *
 * A job's `team.config.sandbox` block says how a task worker's shell commands
 * are to be run and what the worker is told about its own cage. Two of the four
 * builders here are security-shaped: `buildExecWrapper` produces the literal
 * `sudo -u` / `systemd-run` / `chroot --userspec` prefix a worker's commands are
 * run behind, so its defaults decide which uid the commands land as, and
 * `buildSandboxConstraints` is prompt text, which this programme treats as a
 * frozen contract.
 *
 * This is NOT the agent sandbox in `agents/sandbox/`. That one is the
 * per-agent `sandbox` block in the config file, a different type of the same
 * name; this one is the orchestration `SandboxConfig` in `./types.ts`, and the
 * two are unrelated. Enforcement lives elsewhere: the gateway's own sandbox
 * mechanism for the "gateway" strategy, and the OS wrappers below for the
 * Linux-native strategies.
 */

import type { SandboxConfig, WorkspaceRef } from "./types.js";

/**
 * Build sandbox constraint instructions that are injected into the
 * task worker's system/prepend prompt. These tell the agent what it
 * may and may not do, and how its commands will be executed.
 *
 * The actual enforcement comes from two places:
 *  1. The gateway's sandbox mechanism (Docker or tool policy) for
 *     strategy "gateway".
 *  2. OS-level wrappers (sudo/systemd-run/chroot) for the Linux
 *     native strategies -- the coordinator's spawn prompt includes
 *     exec wrapper instructions that the gateway applies.
 */
export function buildSandboxConstraints(
  sandbox: SandboxConfig,
  workspaces: WorkspaceRef[],
): string {
  if (!sandbox.enabled) return "";

  const strategy = sandbox.strategy ?? "gateway";
  const lines: string[] = [
    "## Sandbox Constraints",
    "",
    "This task runs in a **sandboxed environment**. The following restrictions apply:",
    "",
  ];

  // Filesystem restrictions
  const allowedPaths = sandbox.allowedPaths?.length
    ? sandbox.allowedPaths
    : workspaces.filter((w) => w.provider === "local").map((w) => w.uri);

  if (allowedPaths.length > 0) {
    lines.push("### Filesystem access");
    lines.push("");
    lines.push("You may ONLY read and write files within these directories:");
    for (const p of allowedPaths) {
      lines.push(`- \`${p}\``);
    }
    lines.push("");
    lines.push(
      "Do NOT attempt to access files outside these paths. Any path traversal (../) is forbidden.",
    );
    lines.push("");
  }

  // Denied commands
  if (sandbox.deniedCommands?.length) {
    lines.push("### Denied commands");
    lines.push("");
    lines.push("You must NOT execute the following commands:");
    for (const cmd of sandbox.deniedCommands) {
      lines.push(`- \`${cmd}\``);
    }
    lines.push("");
  }

  // Network restrictions
  if (sandbox.denyNetwork) {
    lines.push("### Network access");
    lines.push("");
    lines.push(
      "Network access is **disabled**. Do not attempt to fetch URLs, install packages from remote registries, or make outbound connections.",
    );
    lines.push("");
  }

  // Strategy-specific instructions
  switch (strategy) {
    case "sudo":
      lines.push("### Execution context");
      lines.push("");
      lines.push(
        `All commands run as OS user \`${sandbox.runAsUser ?? "agent-sandbox"}\` via \`sudo -u\`.`,
      );
      lines.push(
        "You do not have root privileges. You can only access files owned by or readable to this user.",
      );
      lines.push("");
      break;

    case "systemd-run":
      lines.push("### Execution context");
      lines.push("");
      lines.push("All commands run inside an ephemeral systemd scope with:");
      lines.push("- `ProtectHome=yes` (no access to home directories)");
      lines.push("- `ProtectSystem=strict` (read-only system paths)");
      lines.push("- `PrivateTmp=yes` (isolated /tmp)");
      if (allowedPaths.length > 0) {
        lines.push(`- \`ReadWritePaths=${allowedPaths.join(" ")}\``);
      }
      if (sandbox.denyNetwork) {
        lines.push("- `PrivateNetwork=yes` (no network)");
      }
      lines.push("");
      break;

    case "chroot":
      lines.push("### Execution context");
      lines.push("");
      lines.push(
        `All commands run inside a chroot jail at \`${sandbox.chrootPath ?? "/srv/agent-jail"}\`.`,
      );
      lines.push("The root filesystem is the jail -- there is no path to the host filesystem.");
      if (sandbox.runAsUser) {
        lines.push(`Commands execute as user \`${sandbox.runAsUser}\`.`);
      }
      lines.push("");
      break;

    case "gateway":
      lines.push("### Execution context");
      lines.push("");
      lines.push(
        "The gateway sandbox is active. Tool execution is isolated by the gateway's built-in sandbox mechanism.",
      );
      lines.push("");
      break;
  }

  lines.push(
    "IMPORTANT: Respect all sandbox constraints. Do not try to escalate privileges, escape the sandbox, or circumvent any of these restrictions.",
  );

  return lines.join("\n");
}

/**
 * Build the exec wrapper prefix for a given sandbox strategy.
 * This is prepended to shell commands by the coordinator when
 * spawning task workers (or can be injected into the agent's
 * system prompt as the "how to run commands" instruction).
 *
 * For the "gateway" strategy, returns empty -- the gateway handles
 * it via its own sandbox config.
 */
export function buildExecWrapper(sandbox: SandboxConfig): string {
  if (!sandbox.enabled) return "";

  const strategy = sandbox.strategy ?? "gateway";

  switch (strategy) {
    case "sudo": {
      const user = sandbox.runAsUser ?? "agent-sandbox";
      return `sudo -u ${user} --`;
    }

    case "systemd-run": {
      // Use --scope (synchronous, blocks until command finishes).
      // DynamicUser is not valid for scope units, so we rely on
      // ProtectHome + ProtectSystem + NoNewPrivileges for hardening.
      const parts = [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "-p ProtectHome=yes",
        "-p ProtectSystem=strict",
        "-p PrivateTmp=yes",
        "-p NoNewPrivileges=yes",
      ];
      if (sandbox.allowedPaths?.length) {
        parts.push(`-p ReadWritePaths=${sandbox.allowedPaths.join(" ")}`);
      }
      if (sandbox.denyNetwork) {
        parts.push("-p PrivateNetwork=yes");
      }
      return parts.join(" ") + " --";
    }

    case "chroot": {
      const jail = sandbox.chrootPath ?? "/srv/agent-jail";
      if (sandbox.runAsUser) {
        // --userspec drops privileges inside the jail in a single call
        return `chroot --userspec=${sandbox.runAsUser} ${jail}`;
      }
      return `chroot ${jail}`;
    }

    case "gateway":
    default:
      return "";
  }
}

/**
 * Build gateway agent config overrides for the "gateway" strategy.
 * Returns an object suitable for passing to the gateway's agent
 * config when spawning a subagent session. The coordinator prompt
 * tells agents about the sandbox; this function produces the
 * machine-readable config that enforces it on the gateway side.
 *
 * Not yet wired into the spawn flow -- the gateway's sessions_spawn
 * RPC does not currently accept per-call sandbox overrides. This is
 * ready to integrate once that gateway feature lands.
 */
export function buildGatewayAgentSandboxConfig(
  sandbox: SandboxConfig,
  workspaces: WorkspaceRef[],
): Record<string, unknown> | undefined {
  if (!sandbox.enabled) return undefined;

  const strategy = sandbox.strategy ?? "gateway";
  if (strategy !== "gateway") return undefined;

  const localPaths = workspaces
    .filter((w) => w.provider === "local" && w.uri.trim())
    .map((w) => w.uri);

  const config: Record<string, unknown> = {
    sandbox: {
      mode: "all",
      scope: "session",
      workspaceAccess: "rw",
      ...(sandbox.gatewayOverrides ?? {}),
    },
  };

  // If specific paths are allowed, add them as bind mounts
  const bindPaths = sandbox.allowedPaths?.length ? sandbox.allowedPaths : localPaths;
  if (bindPaths.length > 0) {
    const binds = bindPaths.map((p) => `${p}:${p}:rw`);
    (config.sandbox as Record<string, unknown>).docker = {
      binds,
      ...(sandbox.denyNetwork ? { network: "none" } : {}),
    };
  }

  return config;
}

/**
 * Build a summary line describing the active sandbox for status displays.
 */
export function buildSandboxStatusLine(sandbox: SandboxConfig): string {
  if (!sandbox.enabled) return "";
  const strategy = sandbox.strategy ?? "gateway";
  const parts = [`sandbox: ${strategy}`];
  if (sandbox.runAsUser) parts.push(`user: ${sandbox.runAsUser}`);
  if (sandbox.denyNetwork) parts.push("network: denied");
  if (sandbox.allowedPaths?.length) {
    parts.push(`paths: ${sandbox.allowedPaths.length} allowed`);
  }
  return `[${parts.join(" | ")}]`;
}
