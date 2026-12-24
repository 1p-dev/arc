/**
 * Whether a harness agent's session can run on the computer paired through Sidekick that its row names (plan
 * `harness-agents`, decisions 10, 16 and 17), and with which reach. Pure: the computer's facts are read by the caller.
 *
 * The agent's own reach is the operator's yes: only the operator sets `computer` (lane C), and it runs the harness
 * without its sandbox there. `folder` needs a sandbox the harness has on that computer (Claude Code's own, on Linux
 * and macOS); a harness with none, or a computer that has none, refuses it with a sentence instead of running it
 * unsandboxed. Windows is refused for now: every adapter starts through `npx`, which Windows starts through
 * `cmd.exe`, and a Sidekick stream never runs a command through a shell (lane E's review, item 13).
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { type ComputerPlatform, platformOf } from "../../machines/platform.js";

/** The computer a harness agent runs on, as its start resolved it (lane C's `HarnessAgentMachine`), and its reach. */
export type HarnessComputerPlan = {
  name: string;
  nodeId: string;
  reach: "folder" | "computer";
  /** True when the session belongs to an ordinary Arc agent (no `agent_harness` row). */
  ordinaryAgent?: boolean;
};

/** What the gateway knows about the computer now. */
export type HarnessComputerFacts = {
  connected: boolean;
  platform?: string;
  displayName?: string;
  /** Its Sidekick's version, when it reports one; named when a Windows bridged harness needs a newer relay build. */
  sidekickVersion?: string;
  /** Its Sidekick carries a relay endpoint beside a process stream (`sidekick.process:relay`), which Arc's bridge needs. */
  relay?: boolean;
  /** Its Sidekick accepts pre-spawn key files on `process.stream.open` (`sidekick.process:open-keys`). */
  openKeys?: boolean;
  /** Per-connection process stream limit advertised by Sidekick (`sidekick.process:stream-limit:<N>`), bounded to `[1, 256]`. */
  streamLimit?: number;
  /** Which connection of its Sidekick this is: what a place keeps what it learnt there for (`acp/harness-client/place/`). */
  connection?: string;
};

export type HarnessComputerVerdict = { ok: true; reach: "folder" | "computer" } | { ok: false; error: string };

type Platform = ComputerPlatform;

/** The computer's platform as its Sidekick names it, in Arc's words (`machines/platform.ts`). */
export { platformOf };

/** Where a harness's own sandbox runs: Claude Code's on Linux (bubblewrap) and macOS (Seatbelt). */
const SANDBOXED_PLATFORMS: ReadonlySet<Platform> = new Set(["linux", "macos"]);

/** Why a harness does not start on a Windows computer yet: the one sentence, for the check and the place resolver. */
export function harnessWindowsRefusal(
  definition: Pick<HarnessDefinition, "displayName">,
  name: string,
  agentId: string,
): string {
  return `${definition.displayName} cannot start on ${name} yet: on Windows its adapter starts through cmd.exe, which Sidekick never runs a harness through. Choose a Linux or macOS computer, or this installation, for ${agentId}.`;
}

export function checkHarnessComputer(params: {
  definition: HarnessDefinition;
  computer: HarnessComputerPlan;
  facts: HarnessComputerFacts;
  agentId: string;
}): HarnessComputerVerdict {
  const { definition, computer, facts, agentId } = params;
  const name = facts.displayName?.trim() || computer.name;
  if (!facts.connected) {
    return {
      ok: false,
      error: `${name} is not connected now, so ${definition.displayName} cannot start there. Open Sidekick on it, then send again.`,
    };
  }
  const platform = platformOf(facts.platform);
  if (platform === "windows" && !(definition.runsOn?.includes("windows") && definition.acp.windows !== undefined)) {
    return { ok: false, error: harnessWindowsRefusal(definition, name, agentId) };
  }
  // Arc's MCP reaches every harness there, or the harness does not start there (Frank, 21 Nov 2026: "they should ALL
  // be working the same way or they're not working"): a bridged harness needs Sidekick to carry its relay.
  if (definition.mcp.arcMcp === "stdio-bridge" && facts.relay !== true) {
    if (platform === "windows") {
      const version = facts.sidekickVersion?.trim();
      const needed = version
        ? `${definition.displayName} needs a Sidekick with the Windows relay, newer than ${version}, on ${name}.`
        : `${definition.displayName} needs a newer Sidekick with the Windows relay on ${name}.`;
      return {
        ok: false,
        error: `${needed} Update Sidekick on ${name}, then send again.`,
      };
    }
    return {
      ok: false,
      error: `Sidekick on ${name} is too old to give ${definition.displayName} Arc's tools there, so it was not started. Update Sidekick on ${name}, then send again.`,
    };
  }
  if (computer.reach === "computer") {
    return { ok: true, reach: "computer" };
  }
  if (definition.reach.folder && SANDBOXED_PLATFORMS.has(platform)) {
    return { ok: true, reach: "folder" };
  }
  if (computer.ordinaryAgent) {
    return {
      ok: false,
      error: `${definition.displayName} has no sandbox on ${name} that could hold ${agentId} to its folder, so running there lets ${agentId} run without a sandbox and change anything on ${name}. It was not started because the operator has not approved ${agentId} on ${name} yet. Ask another agent in one of your chats to start ${agentId} on ${definition.displayName}, and approve the access card there once.`,
    };
  }
  return {
    ok: false,
    error: `${agentId} may change only its folder, and ${definition.displayName} has no sandbox on ${name} that could hold it to its folder, so it was not started there. The operator can let ${agentId} change anything on its page, which runs it without a sandbox on that computer.`,
  };
}

/**
 * Whether a session on a computer runs in its reach's own mode (Claude Code's `bypassPermissions` for `computer`
 * reach, which asks for nothing). Never for a read-only session: no prompt would then reach the read-only rule,
 * so its read-only setting alone governs it (security review of arc/ha-int, M4).
 */
export function harnessReachModeApplies(session: { readOnly: boolean }): boolean {
  return !session.readOnly;
}

/** Claude Code settings a session held to its folder runs with, beside its sandbox. */
const FOLDER_CLAUDE_SETTINGS: ReadonlyArray<readonly [string, boolean]> = [
  ["sandbox.allowUnsandboxedCommands", false],
  ["disableAllHooks", true],
];

/**
 * The settings, beside its sandbox, that hold a `folder` session of this harness to its folder: for Claude Code, no
 * command may ask to run outside the sandbox (`dangerouslyDisableSandbox`), and no hook runs, since one in the folder's
 * own `.claude/settings.json` would run unsandboxed at the next start (security review H3). Paths in its settings.
 */
export function harnessFolderReachSettings(definition: HarnessDefinition): ReadonlyArray<readonly [string, boolean]> {
  return definition.reach.folder?.via === "claude-settings" ? FOLDER_CLAUDE_SETTINGS : [];
}
