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

import { olderChatPlaceRefusal } from "../../agents/agent-harness/bound-older-chat.js";
import { boundHarnessTargetConflict } from "../../agents/agent-harness/bound-target.js";
import { buildHarnessHandOver } from "../../agents/agent-harness/hand-over.js";
import { resolveOrdinaryHarnessComputerReach } from "../../agents/agent-harness/ordinary-computer-consent.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "../../agents/agent-harness/ordinary-eligibility.js";
import { resolveHarnessAgentTarget } from "../../agents/agent-harness/start-target.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { type HarnessId, isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessSessionTarget, SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { readAcpSessionEntry } from "../runtime/session-meta.js";
import { harnessAgentSessionMcpServers } from "./harness-mcp-session.js";
import { handOverHash, type HarnessSessionStart } from "./manager.hand-over-meta.js";
import type { HarnessAgentRouting } from "./manager.types.js";

const log = createSubsystemLogger("acp");

function readBoundHarnessSessionTarget(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  entry?: SessionEntry;
}): HarnessSessionTarget | undefined {
  const entry =
    params.entry !== undefined
      ? params.entry
      : readAcpSessionEntry({ sessionKey: params.sessionKey, cfg: params.cfg })?.entry;
  const state = readSessionTarget({ sessionKey: params.sessionKey, entry });
  if (state.status === "absent") {
    return undefined;
  }
  if (state.status === "invalid") {
    log.warn(`evt=acp_handover_target_invalid session=${params.sessionKey} error=${state.error}`);
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      "This chat's recorded run place can't be read; open a new chat.",
    );
  }
  if (state.target.kind !== "harness") {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `Session ${params.sessionKey} is bound to native Arc execution and cannot run on a coding harness.`,
    );
  }
  return state.target;
}

function assertBoundHarnessTargetMatchesResolved(params: {
  sessionKey: string;
  agentId: string | undefined;
  boundTarget: HarnessSessionTarget;
  resolved: ReturnType<typeof resolveHarnessAgentTarget>;
  cfg?: PlayerOneConfig;
}): void {
  const { sessionKey, agentId, boundTarget, resolved, cfg } = params;
  if (resolved.kind === "none" || !agentId) {
    const seededSelf =
      boundTarget.place.kind === "gateway" &&
      Boolean(agentId) &&
      normalizeAgentId(agentId ?? "") === boundTarget.harness;
    const ordinaryAuthorized =
      Boolean(agentId) &&
      isOrdinaryAgentAuthorizedForHarnessTarget({
        agentId: agentId ?? "",
        harness: boundTarget.harness,
        placeKind: boundTarget.place.kind,
        ...(boundTarget.place.kind === "sidekick" ? { nodeId: boundTarget.place.nodeId } : {}),
        ...(cfg ? { cfg } : {}),
      });
    if (!seededSelf && !ordinaryAuthorized) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Session ${sessionKey} is bound to harness "${boundTarget.harness}", which no longer matches an authorized harness agent.`,
      );
    }
    return;
  }
  if (resolved.kind === "refused") {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", resolved.error);
  }
  const conflict = boundHarnessTargetConflict({
    bound: boundTarget,
    resolved: resolved.target,
    agentId,
  });
  if (conflict) {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", `Session ${sessionKey} is ${conflict}. Start a new chat.`);
  }
}

/** Refuses an older chat, one with no stored place, whose saved handle names another computer or sign-in home. */
function assertOlderChatKeepsItsPlace(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  entry?: SessionEntry;
  resolved: ReturnType<typeof resolveHarnessAgentTarget>;
}): void {
  if (params.resolved.kind === "none" || params.resolved.kind === "refused") {
    return;
  }
  const entry = params.entry ?? readAcpSessionEntry({ sessionKey: params.sessionKey, cfg: params.cfg })?.entry;
  const refusal = olderChatPlaceRefusal({ entry, resolved: params.resolved.target });
  if (refusal) {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", refusal);
  }
}

/**
 * The routing profile and the paired computer a harness agent's row names; none for a session whose agent is no harness
 * agent, and neither for one on its harness's own profile on this installation (`harness-endpoint.ts`).
 */
export async function readHarnessAgentRouting(
  sessionKey: string,
  opts?: { cfg?: PlayerOneConfig; entry?: SessionEntry; harness?: HarnessId; machine?: string; signInHome?: string },
): Promise<HarnessAgentRouting | undefined> {
  const boundTarget = readBoundHarnessSessionTarget({ sessionKey, cfg: opts?.cfg, entry: opts?.entry });
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (boundTarget) {
    const resolved = agentId ? resolveHarnessAgentTarget({ agentId }) : { kind: "none" as const };
    assertBoundHarnessTargetMatchesResolved({
      sessionKey,
      agentId,
      boundTarget,
      resolved,
      ...(opts?.cfg ? { cfg: opts.cfg } : {}),
    });
  } else if (agentId) {
    assertOlderChatKeepsItsPlace({
      sessionKey,
      cfg: opts?.cfg,
      entry: opts?.entry,
      resolved: resolveHarnessAgentTarget({ agentId }),
    });
  }
  const row = agentId ? getAgentHarness(agentId) : undefined;
  const sessionHarness = boundTarget?.harness ?? opts?.harness ?? row?.harness;
  const effectiveSignInHome =
    boundTarget?.signIn?.home ?? opts?.signInHome ?? (row?.signInHome ? row.signInHome : undefined);
  if (row) {
    return {
      ...(row.routingProfile ? { routingProfile: row.routingProfile } : {}),
      ...(row.routingProfile && row.routingProfileSetBy === "agent"
        ? { routingProfileNotByPerson: true as const }
        : {}),
      ...(row.machine ? { machine: row.machine } : {}),
      ...(row.machine && effectiveSignInHome && sessionHarness && isMachineSignedInHarness(sessionHarness)
        ? { signInHome: effectiveSignInHome }
        : {}),
    };
  }
  const ordinaryMachine =
    boundTarget?.place.kind === "sidekick" ? boundTarget.place.name : opts?.machine?.trim() || undefined;
  if (ordinaryMachine) {
    return {
      machine: ordinaryMachine,
      ...(effectiveSignInHome && sessionHarness && isMachineSignedInHarness(sessionHarness)
        ? { signInHome: effectiveSignInHome }
        : {}),
    };
  }
  return undefined;
}

export async function readHarnessSessionStart(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  cwd: string | undefined;
  entry?: SessionEntry;
  harness?: HarnessId;
  machine?: string;
  signInHome?: string;
}): Promise<HarnessSessionStart> {
  const boundTarget = readBoundHarnessSessionTarget({
    sessionKey: params.sessionKey,
    cfg: params.cfg,
    entry: params.entry,
  });
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  const resolved = agentId ? resolveHarnessAgentTarget({ agentId }) : { kind: "none" as const };
  if (boundTarget) {
    assertBoundHarnessTargetMatchesResolved({
      sessionKey: params.sessionKey,
      agentId,
      boundTarget,
      resolved,
      cfg: params.cfg,
    });
  } else {
    assertOlderChatKeepsItsPlace({ sessionKey: params.sessionKey, cfg: params.cfg, entry: params.entry, resolved });
  }
  if (resolved.kind === "none" || !agentId) {
    const ordinaryHarness = boundTarget?.harness ?? params.harness;
    const ordinarySidekick: { name: string; nodeId: string } | undefined =
      boundTarget?.place.kind === "sidekick"
        ? { name: boundTarget.place.name, nodeId: boundTarget.place.nodeId }
        : params.machine?.trim()
          ? (() => {
              const found = readMachine(params.machine.trim());
              return found?.kind === "sidekick" ? { name: found.name, nodeId: found.nodeId } : undefined;
            })()
          : undefined;
    const placeKind = ordinarySidekick ? "sidekick" : "gateway";
    if (agentId && ordinaryHarness) {
      if (
        isOrdinaryAgentAuthorizedForHarnessTarget({
          agentId,
          harness: ordinaryHarness,
          placeKind,
          ...(ordinarySidekick ? { nodeId: ordinarySidekick.nodeId } : {}),
          cfg: params.cfg,
        })
      ) {
        const home = resolveAgentWorkspaceDir(params.cfg, agentId);
        const handOver = await buildHarnessHandOver({
          agentId,
          sessionKey: params.sessionKey,
          harness: ordinaryHarness,
          cfg: params.cfg,
          ...(ordinarySidekick ? { machine: ordinarySidekick } : {}),
        });
        const deliveredHandOver = {
          text: handOver.systemPrompt,
          hash: handOverHash(handOver.systemPrompt),
          inArc: handOver.inArc,
          arcSkill: handOver.arcSkill,
        };
        if (ordinarySidekick) {
          const effectiveSignInHome = boundTarget?.signIn?.home ?? params.signInHome;
          const reach = resolveOrdinaryHarnessComputerReach({
            agentId,
            nodeId: ordinarySidekick.nodeId,
            harness: ordinaryHarness,
          });
          return {
            additionalDirectories: [],
            readOnly: false,
            computer: {
              name: ordinarySidekick.name,
              nodeId: ordinarySidekick.nodeId,
              reach,
              ordinaryAgent: true,
              ...(isMachineSignedInHarness(ordinaryHarness) && effectiveSignInHome
                ? { home: effectiveSignInHome }
                : {}),
            },
            handOver: deliveredHandOver,
          };
        }
        const cwd = params.cwd ?? handOver.cwd;
        return {
          ...(params.cwd ? {} : { cwd: handOver.cwd }),
          additionalDirectories: cwd === home ? [] : [home],
          readOnly: false,
          handOver: deliveredHandOver,
        };
      }
      const seededSelf = placeKind === "gateway" && normalizeAgentId(agentId) === ordinaryHarness;
      if (!seededSelf) {
        throw new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          `Agent "${agentId}" is not authorized to start a session on harness "${ordinaryHarness}".`,
        );
      }
    }
    return { additionalDirectories: [], readOnly: false };
  }
  if (resolved.kind === "refused") {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", resolved.error);
  }
  const { home, machine } = resolved.target;
  const sessionHarness = boundTarget?.harness ?? params.harness ?? resolved.target.harness;
  const [handOver, mcp] = await Promise.all([
    buildHarnessHandOver({ agentId, sessionKey: params.sessionKey, harness: sessionHarness }),
    harnessAgentSessionMcpServers({ cfg: params.cfg, sessionKey: params.sessionKey, harness: sessionHarness }),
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
    const effectiveSignInHome =
      boundTarget?.signIn?.home ??
      params.signInHome ??
      (resolved.target.row.signInHome ? resolved.target.row.signInHome : undefined);
    // On a paired computer the client finds the agent's folder there: no folder of this installation goes with it.
    return {
      additionalDirectories: [],
      readOnly: resolved.target.row.readOnly,
      computer: {
        name: machine.name,
        nodeId: machine.nodeId,
        reach: resolved.target.row.reach,
        ...(isMachineSignedInHarness(sessionHarness) && effectiveSignInHome ? { home: effectiveSignInHome } : {}),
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
