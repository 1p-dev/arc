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
import { isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { TOOLS_ACP_HARNESS } from "../tools/policy/agent-tool-groups.js";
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
  isTurnFromInside: (runId: string | undefined) => boolean;
  mayStartHarness: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
};

/** A start's refusal, with the status the `teammate` answer carries. */
export type HarnessStartRefusal = { status: "error" | "forbidden"; error: string };

/** `teammate` start of a harness: from a session, in a turn from inside, with coding harnesses among its tools. */
export async function harnessTeammateStartRefusal(
  params: { starterKey: string; runId: string | undefined; cfg: PlayerOneConfig },
  deps: HarnessStarterDeps,
): Promise<HarnessStartRefusal | null> {
  if (!params.starterKey) {
    return { status: "error", error: "A harness is started from a session, as its worker." };
  }
  if (!deps.isTurnFromInside(params.runId)) {
    return {
      status: "forbidden",
      error:
        "A harness runs on this machine with full access to its folder, so only a turn from inside this installation starts one. Nothing was started.",
    };
  }
  if (!(await deps.mayStartHarness(params.starterKey, params.cfg))) {
    return {
      status: "forbidden",
      error: "Your tools do not include coding harnesses, so you cannot start one. Nothing was started.",
    };
  }
  return null;
}

export type SpawnAcpSandboxMode = "inherit" | "require";

/** The spawn's own gate: a sandboxed requester is refused, since a harness runs on the host. */
export function harnessSpawnRequesterRefusal(params: {
  cfg: PlayerOneConfig;
  requesterSessionKey?: string;
  requesterSandboxed?: boolean;
  sandbox?: SpawnAcpSandboxMode;
}): string | undefined {
  const sandboxMode = params.sandbox === "require" ? "require" : "inherit";
  const requesterRuntime = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    sessionKey: params.requesterSessionKey,
  });
  const requesterSandboxed = params.requesterSandboxed === true || requesterRuntime.sandboxed;
  if (requesterSandboxed) {
    return 'Sandboxed sessions cannot spawn ACP sessions because runtime="acp" runs on the host. Use runtime="subagent" from sandboxed sessions.';
  }
  if (sandboxMode === "require") {
    return 'sessions_spawn sandbox="require" is unsupported for runtime="acp" because ACP sessions run outside the sandbox. Use runtime="subagent" or sandbox="inherit".';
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

/** Who is making or changing a harness agent: the operator on the page, or an agent in its turn. */
export type HarnessCreator =
  | { kind: "operator" }
  | { kind: "agent"; sessionKey?: string; runId?: string; sandboxed?: boolean };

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
  if (!deps.isTurnFromInside(creator.runId)) {
    return refuse(
      "harness_creator_forbidden",
      `A harness agent runs on this machine with full access to its folder, so only a turn from inside this installation can ${words.what} one. ${words.done}`,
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
