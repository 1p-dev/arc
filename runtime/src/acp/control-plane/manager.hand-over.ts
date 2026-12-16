/**
 * What a harness agent's session starts with (plan `harness-agents`, decision 6; round contract 4): its hand-over,
 * read fresh from its files at every start (`agents/agent-harness/hand-over.ts`), the extra folders it may use, and
 * whether it is read-only. A session whose key's agent is no harness agent (a harness started by name, `agent:kimi:...`)
 * starts with none of them and keeps today's first-prompt brief.
 *
 * The hand-over reaches the harness at the session's first start: in its system prompt where the backend delivers
 * one for that harness, else at the head of its first prompt. A harness keeps the first start's prompt through every
 * resume (lane F: Claude Code and Codex ignore a new one at load or resume), so the hash of what it was given is kept
 * in the session's metadata, and a resume whose hand-over has changed since leads its next turn with the new one
 * (`handOverPending`).
 */

import { buildHarnessHandOver } from "../../agents/agent-harness/hand-over.js";
import { resolveHarnessAgentTarget } from "../../agents/agent-harness/start-target.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { harnessAgentSessionMcpServers } from "./harness-mcp-session.js";
import { handOverHash, type HarnessSessionStart } from "./manager.hand-over-meta.js";
import type { HarnessAgentRouting } from "./manager.types.js";

/**
 * The routing profile and the paired computer a harness agent's row names; none for a session whose agent is no harness
 * agent, and neither for one on its harness's own profile on this installation (`harness-endpoint.ts`).
 */
export async function readHarnessAgentRouting(sessionKey: string): Promise<HarnessAgentRouting | undefined> {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  const row = agentId ? getAgentHarness(agentId) : undefined;
  return row
    ? {
        ...(row.routingProfile ? { routingProfile: row.routingProfile } : {}),
        ...(row.machine ? { machine: row.machine } : {}),
        ...(row.machine && row.signInHome ? { signInHome: row.signInHome } : {}),
      }
    : undefined;
}

export async function readHarnessSessionStart(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  cwd: string | undefined;
}): Promise<HarnessSessionStart> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  const resolved = agentId ? resolveHarnessAgentTarget({ agentId }) : { kind: "none" as const };
  if (resolved.kind === "none" || !agentId) {
    return { additionalDirectories: [], readOnly: false };
  }
  if (resolved.kind === "refused") {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", resolved.error);
  }
  const { home, machine } = resolved.target;
  const [handOver, mcp] = await Promise.all([
    buildHarnessHandOver({ agentId, sessionKey: params.sessionKey }),
    harnessAgentSessionMcpServers({ cfg: params.cfg, sessionKey: params.sessionKey }),
  ]);
  const cwd = params.cwd ?? handOver.cwd;
  // A server the agent selected that could not be given is said in the hand-over, by name and why, never a value.
  const text =
    mcp.notices.length > 0
      ? `${handOver.systemPrompt}\n\n## MCP servers you were not given\n\n${mcp.notices.map((notice) => `- ${notice}`).join("\n")}`
      : handOver.systemPrompt;
  const deliveredHandOver = {
    text,
    hash: handOverHash(text),
    inArc: handOver.inArc,
    arcSkill: handOver.arcSkill,
  };
  if (machine) {
    // On a paired computer the client finds the agent's folder there: no folder of this installation goes with it.
    return {
      additionalDirectories: [],
      readOnly: resolved.target.row.readOnly,
      computer: {
        name: machine.name,
        nodeId: machine.nodeId,
        reach: resolved.target.row.reach,
        ...(resolved.target.row.signInHome ? { home: resolved.target.row.signInHome } : {}),
      },
      ...(mcp.servers.length > 0 ? { mcpServers: mcp.servers } : {}),
      handOver: deliveredHandOver,
    };
  }
  return {
    ...(params.cwd ? {} : { cwd: handOver.cwd }),
    // Its home is open to it from any other folder: one inside it, or one a chat started in before it had a home.
    additionalDirectories: cwd === home ? [] : [home],
    readOnly: resolved.target.row.readOnly,
    ...(mcp.servers.length > 0 ? { mcpServers: mcp.servers } : {}),
    handOver: deliveredHandOver,
  };
}
