/**
 * Who may start a coding harness, and who may make or change a harness agent,
 * which carries a start's gates, since the agent made is a harness that runs on
 * this machine with full access to its folder.
 *
 * - A `teammate` start (`harnessTeammateStartRefusal`, asked by
 *   `team-chat/start-harness.ts`): from a session, in a turn from inside this
 *   installation, by an agent whose tools include coding harnesses.
 * - The spawn every start shares (`harnessSpawnRequesterRefusal`, asked by
 *   `agents/acp-spawn.ts`): a sandboxed requester is refused, since a harness
 *   runs on the host.
 * - A person opening a chat with a harness agent (`harnessChatOpenRefusal`,
 *   asked by `agent-harness/open-chat.ts`): only a person's own words open one,
 *   with ACP on and the harness allowed.
 * - Making or changing a harness agent (`harnessCreatorRefusal`, asked by
 *   `agent-harness/creation.ts` and `update.ts`): an agent that is not
 *   sandboxed or jailed, in a turn from inside, with coding harnesses among its
 *   tools; the operator passes as the operator.
 *
 * "Coding harnesses among its tools" is `oc_sessions_spawn` in the agent's
 * allowlist (`TOOLS_ACP_HARNESS`), read here alone, until a finer-grained
 * permission replaces it (the orchestrator, 21 Nov 2026: kept as the mark, no
 * migration of stored allowlists).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { isAcpSessionKey, isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { ToolCallConfirm } from "../confirm/call.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { TOOLS_ACP_HARNESS } from "../tools/policy/agent-tool-groups.js";
import { type HarnessAgentUseDeps, harnessAgentUseRefusal } from "./agent-use.js";
import { isAcpEnabledByPolicy, resolveAcpAgentPolicyError } from "./policy.js";
import type { HarnessPermissionRefusal } from "./settings.js";

/**
 * Whether this session may start a harness: its agent's tools include coding
 * harnesses, and it is not a session the spawn loop guard or the subagent
 * policy keeps from spawning. The allowlist and the subagent policy are read
 * on demand, so the rules' entry stays light for the doors that only ask the
 * switches.
 */
export async function sessionMayStartHarness(sessionKey: string, cfg: PlayerOneConfig): Promise<boolean> {
  const { readAgentToolAllowlist } = await import("../tools/policy/allowlist.js");
  const allowlist = await readAgentToolAllowlist(resolveAgentIdFromSessionKey(sessionKey));
  if (allowlist && !TOOLS_ACP_HARNESS.some((tool) => allowlist.has(tool))) {
    return false;
  }
  if (!isSubagentSessionKey(sessionKey)) {
    return true;
  }
  const [{ isToolAllowedByPolicyName }, { resolveSubagentToolPolicyForSession }] = await Promise.all([
    import("../tool-policy-match.js"),
    import("../pi-tools.policy.js"),
  ]);
  return isToolAllowedByPolicyName("sessions_spawn", resolveSubagentToolPolicyForSession(cfg, sessionKey));
}

/** What a gate reads, given so a test can state it. */
export type HarnessStarterDeps = {
  /**
   * Whether the session may start, make or change a harness in this turn by the inside rule (`insideTurnDrives`, read
   * with the run's origin); that rule when left out. The one gate on who: a `teammate` start and a harness agent's
   * making or change both ask it.
   */
  drives?: (sessionKey: string, runId: string | undefined) => boolean | Promise<boolean>;
  mayStartHarness: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
  agentUse?: HarnessAgentUseDeps;
};

/** The inside rule, with the turn's origin as its run holds it; loaded on demand, as the allowlist is. */
async function drivesByInsideRule(sessionKey: string, runId: string | undefined): Promise<boolean> {
  const [{ insideTurnDrives }, { readRunTurnOrigin }] = await Promise.all([
    import("../tools/policy/operator-devices.js"),
    import("../turn-origin.js"),
  ]);
  return insideTurnDrives({ sessionKey, turn: readRunTurnOrigin(runId) });
}

/** A start's refusal, with the status the `teammate` answer carries. */
export type HarnessStartRefusal = { status: "error" | "forbidden"; error: string };

/**
 * `teammate` start of a harness: from a session, in a turn from inside, with coding harnesses among its tools, and,
 * for the harness agent `agentId`, an account its "Let my agents use it" switch lets agents use (`agent-use.ts`): a
 * start is an agent's, never a person's own chat.
 */
export async function harnessTeammateStartRefusal(
  params: {
    starterKey: string;
    runId: string | undefined;
    cfg: PlayerOneConfig;
    agentId?: string;
    redactLocations?: boolean;
    /** Optional lazy project resolver run only after who-may-start checks pass. */
    resolveProject?: () =>
      | { ok: true; projectId?: string }
      | { ok: false; status: "error" | "forbidden"; error: string };
  },
  deps: HarnessStarterDeps,
): Promise<HarnessStartRefusal | null> {
  if (!params.starterKey) {
    return { status: "error", error: "A harness is started from a session, as its worker." };
  }
  const drives = deps.drives ?? drivesByInsideRule;
  if (!(await drives(params.starterKey, params.runId))) {
    // A harness's own session starts none whatever its turn (`insideSessionMayDrive`), so its origin is not the reason.
    if (isAcpSessionKey(params.starterKey)) {
      return {
        status: "forbidden",
        error:
          "A coding harness can't start another harness. Ask your lead to start it, or message it if it's already running. Nothing was started.",
      };
    }
    return {
      status: "forbidden",
      error:
        "A harness runs on this machine with full access to its folder, so only work from inside this installation (the operator, its own agents, and the jobs and flows they wrote) starts one. This turn came from outside, or from work an outside turn passed on, or has no origin recorded. Nothing was started.",
    };
  }
  if (!(await deps.mayStartHarness(params.starterKey, params.cfg))) {
    return {
      status: "forbidden",
      error: "Your tools do not include coding harnesses, so you cannot start one. Nothing was started.",
    };
  }
  if (params.agentId) {
    let projectId: string | undefined;
    if (params.resolveProject) {
      const resolved = params.resolveProject();
      if (!resolved.ok) {
        return { status: resolved.status, error: resolved.error };
      }
      projectId = resolved.projectId?.trim() || undefined;
    }
    const agentUse = await harnessAgentUseRefusal(
      {
        agentId: params.agentId,
        starterSessionKey: params.starterKey,
        ...(projectId ? { projectId } : {}),
        ...(params.redactLocations ? { redactLocations: true } : {}),
        origin: { passedOn: true },
      },
      ...(deps.agentUse ? [deps.agentUse] : []),
    );
    if (agentUse) {
      return { status: "forbidden", error: `${agentUse} Nothing was started.` };
    }
  }
  return null;
}

/** The spawn's own gate: a sandboxed requester is refused, since a harness runs on the host. */
export function harnessSpawnRequesterRefusal(params: {
  cfg: PlayerOneConfig;
  requesterSessionKey?: string;
  requesterSandboxed?: boolean;
}): string | undefined {
  const requesterRuntime = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    sessionKey: params.requesterSessionKey,
  });
  if (params.requesterSandboxed === true || requesterRuntime.sandboxed) {
    return "A sandboxed session cannot start a coding harness: a harness runs on the host, outside the sandbox.";
  }
  return undefined;
}

/**
 * Opening a harness agent's chat: only a person's own words open one (a message
 * relayed from another session, a contact, a peer or a job carries provenance),
 * with ACP on and the harness allowed. Undefined when it may open.
 */
export function harnessChatOpenRefusal(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  harness: string;
  byPerson: boolean;
}): string | undefined {
  if (!params.byPerson) {
    return `A chat with ${params.agentId} is opened by a person writing to it, or started with teammate start. Nothing was started.`;
  }
  if (!isAcpEnabledByPolicy(params.cfg)) {
    return "Harness chats are turned off on this installation (acp.enabled is false).";
  }
  return resolveAcpAgentPolicyError(params.cfg, params.harness)?.message;
}

/**
 * One tool call's confirm, for the harness settings an agent confirms rather than being refused (A-1127-07,
 * `settings.ts`): the call (`agents/confirm/call.ts`), and what the call's settings would do that asks a confirm,
 * gathered as the settings are checked.
 */
export type HarnessSettingsConfirm = ToolCallConfirm & { items: string[] };

/** Who is making or changing a harness agent: the operator on the page, or an agent in its turn. */
export type HarnessCreator =
  | { kind: "operator" }
  | {
      kind: "agent";
      sessionKey?: string;
      runId?: string;
      sandboxed?: boolean;
      /** The tool call, when it can confirm (`harness_agent_update`, `agent_create`); without it, a refusal. */
      confirm?: HarnessSettingsConfirm;
    };

export type HarnessCreatorDeps = HarnessStarterDeps & {
  isSessionSandboxed: (sessionKey: string) => boolean;
  config: () => PlayerOneConfig;
};

const refuse = (error: string, message: string): HarnessPermissionRefusal => ({ ok: false, error, message });

/**
 * The gates an agent passes to make or change a harness agent, as a harness
 * start's: a session that is not sandboxed or jailed, a turn from inside this
 * installation, and coding harnesses among its tools. The operator passes them
 * as the operator. Null when it may.
 */
export async function harnessCreatorRefusal(
  creator: HarnessCreator,
  deps: HarnessCreatorDeps,
  words: { what: "make" | "change"; done: string },
): Promise<HarnessPermissionRefusal | null> {
  if (creator.kind !== "agent") {
    return null;
  }
  const sessionKey = creator.sessionKey?.trim() ?? "";
  if (!sessionKey || creator.sandboxed === true || deps.isSessionSandboxed(sessionKey)) {
    return refuse("harness_creator_forbidden", `A sandboxed agent cannot ${words.what} a harness agent. ${words.done}`);
  }
  if (!(await (deps.drives ?? drivesByInsideRule)(sessionKey, creator.runId))) {
    return refuse(
      "harness_creator_forbidden",
      `A harness agent runs on this machine with full access to its folder, so only work from inside this installation (the operator, its own agents, and the jobs and flows they wrote) can ${words.what} one. ${words.done}`,
    );
  }
  if (!(await deps.mayStartHarness(sessionKey, deps.config()))) {
    return refuse(
      "harness_creator_forbidden",
      `Your tools do not include coding harnesses, so you cannot ${words.what} a harness agent. ${words.done}`,
    );
  }
  return null;
}
