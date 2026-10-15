import type { PlayerOneConfig } from "../../config/config.js";
import { SIDEKICK_DEFAULT_NODE_HOST_POLICY } from "../../infra/sidekick-contract.js";
import { listSidekickLineNodes } from "../../infra/sidekick-node-prompt.js";
import { planSidekickLineEntries, type SidekickLineEntry } from "../../infra/sidekick-session-lines.js";
import { detectPromptSource } from "../../routing/prompt-source.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import { isSpeakBackModeActive } from "../../voice/conversation-modes.js";
import { hasActiveVoiceCall } from "../../voice/sessions.js";
import { resolveAgentConfig } from "../agent-scope.js";
import { resolveOperatorDeviceDenial } from "../tools/policy/operator-devices.js";
import { withholdsOperatorFacts } from "./operator-section.js";

/**
 * Which chats are told about the operator's Sidekick computers, and when.
 *
 * The operator's rulings of 2026-09-24 (#810):
 *
 * 1. The lines are transcript entries, written only when they change for the
 *    chat (`infra/sidekick-session-lines.ts` compares; the runner writes).
 * 2. Only a chat that can reach a computer gets them: the operator-device
 *    decider must allow the turn (`tools/policy/operator-devices.ts`, the rule
 *    exec, the nodes tool and the browser tool obey), and its tools must include
 *    one: `exec` on a node or the nodes tool for a computer's line, the browser
 *    tool for a browser's. A turn the decider denies does not even read the
 *    lines its chat already holds (`sidekickEntriesHiddenFrom`, applied by the
 *    runner).
 * 3. They are operator facts, so a turn that gets the operator's name only
 *    (`withholdsOperatorFacts`: a sandboxed agent's, a chat somebody on another
 *    instance started) gets none.
 *
 * And the operator's condition: no voice turn gets a spoken or a persisted
 * Sidekick line. Nothing speaks a system entry (the voice paths forward assistant
 * text only), but a model that has just been handed one may talk about it, which
 * is the #810 failure out loud. So a voice turn writes nothing, and the next
 * typed turn in that chat writes what changed.
 */

/** A voice-call extension session (`voice:<digits>`), which no call registry holds. */
const LEGACY_VOICE_SESSION_PREFIX = "voice:";

/**
 * Is this a turn someone is listening to rather than reading?
 *
 * - a live call on the chat: the browser call, a phone line, and their prime
 *   and flush turns (`hasActiveVoiceCall`, the voice session registry);
 * - a per-call voice chat, `agent:<id>:voice:<id>` (`detectPromptSource`);
 * - the legacy `voice-call` extension, whose turns carry `messageProvider:
 *   "voice"` and a `voice:<digits>` key and never enter the registry;
 * - speak back, where the reply is read aloud by `audio_say`.
 */
export function isSidekickVoiceTurn(params: {
  agentId: string;
  sessionKey: string;
  messageProvider?: string | undefined;
  channelId?: string | undefined;
}): boolean {
  const { agentId, sessionKey } = params;
  if (!sessionKey) {
    return false;
  }
  if (params.messageProvider === "voice" || params.channelId === "voice" || params.channelId === "voice-call") {
    return true;
  }
  if (sessionKey.startsWith(LEGACY_VOICE_SESSION_PREFIX) || detectPromptSource(sessionKey) === "voice") {
    return true;
  }
  if (hasActiveVoiceCall(sessionKey)) {
    return true;
  }
  return Boolean(agentId) && isSpeakBackModeActive(agentId, sessionKey);
}

/**
 * One turn, in the facts the Sidekick rules read. The runner hands the prompt
 * build the same facts it gives the device tools (`pi-tools.ts`), so the lines
 * and the tools answer "who may reach the operator's computers" alike.
 */
export type SidekickTurn = {
  sessionKey: string;
  agentId?: string | undefined;
  /** The parent chat of a helper, when the run knows it. */
  spawnedBy?: string | undefined;
  /** The run's owner verdict; the decider reads it for a channel's turn. */
  senderIsOwner?: boolean | undefined;
  messageProvider?: string | undefined;
  /** The channel the turn arrived on (the message channel, else the provider). */
  channelId?: string | undefined;
  /** A phone call's turn; the decider reads `senderIsOwner` as the caller's verdict. */
  telephonyTurn?: boolean | undefined;
  /** The causal chain of the team-chat message that started this turn, if one did. */
  teamChatChain?: TeamChatCausalChain | undefined;
};

function deviceDenied(turn: SidekickTurn, agentId: string): boolean {
  return (
    resolveOperatorDeviceDenial({
      sessionKey: turn.sessionKey,
      agentId,
      spawnedBy: turn.spawnedBy,
      senderIsOwner: turn.senderIsOwner,
      messageChannel: turn.channelId ?? turn.messageProvider,
      telephonyTurn: turn.telephonyTurn,
      teamChatChain: turn.teamChatChain,
    }) !== undefined
  );
}

/**
 * Is this chat, on this turn, never to be told about Sidekick computers?
 *
 * - The operator-device decider (`agents/tools/policy/operator-devices.ts`)
 *   denies it: a hosted chat or a helper of one, an agent with no access here,
 *   a channel sender who is not the owner. The one answer to "can this chat
 *   reach the operator's computers", the same the device tools obey.
 * - It gets the operator's name only (`withholdsOperatorFacts`).
 * - Someone is listening rather than reading (the voice condition).
 *
 * Shared by the prompt build and by the announcements that land in the chats
 * that were driving a computer (`gateway/sidekick-mode-entry.ts`), which know the
 * chat and nothing about the sender.
 */
export function sidekickLinesWithheld(turn: SidekickTurn): boolean {
  const agentId = turn.agentId?.trim() || resolveAgentIdFromSessionKey(turn.sessionKey) || "";
  return (
    deviceDenied(turn, agentId) ||
    withholdsOperatorFacts({ agentId, sessionKey: turn.sessionKey }) ||
    isSidekickVoiceTurn({ ...turn, agentId, sessionKey: turn.sessionKey })
  );
}

/**
 * Does this turn's model skip the device entries its chat already holds?
 *
 * Every turn the decider denies, and every turn that gets the operator's name
 * only: an owner's turn in a Telegram group wrote the lines there, and the next
 * stranger in that group must not read them. And a voice turn whose sender is
 * not the owner: a phone line bound to the operator's chat reaches the runtime
 * as `webchat`, which the decider's channel rule does not name, so a stranger
 * calling it is caught here. The operator's own voice turns still read them.
 */
export function sidekickEntriesHiddenFrom(turn: SidekickTurn): boolean {
  const agentId = turn.agentId?.trim() || resolveAgentIdFromSessionKey(turn.sessionKey) || "";
  if (deviceDenied(turn, agentId) || withholdsOperatorFacts({ agentId, sessionKey: turn.sessionKey })) {
    return true;
  }
  return turn.senderIsOwner !== true && isSidekickVoiceTurn({ ...turn, agentId, sessionKey: turn.sessionKey });
}

/** What this chat's tools can reach: a paired computer, a paired browser, both or neither. */
export type SidekickReach = { computers: boolean; browsers: boolean };

/**
 * Can this agent's `exec` run on a paired computer? The node host policy, the
 * agent's own over the instance's, defaults to allow; a policy of deny still
 * admits an agent whose configured host is the node itself
 * (`bash-tools.exec-host-routing.ts`).
 */
export function execReachesSidekickComputer(config: PlayerOneConfig | undefined, agentId: string): boolean {
  const agentExec = config && agentId ? resolveAgentConfig(config, agentId)?.tools?.exec : undefined;
  const globalExec = config?.tools?.exec;
  const nodeHost = agentExec?.nodeHost ?? globalExec?.nodeHost ?? SIDEKICK_DEFAULT_NODE_HOST_POLICY;
  const host = agentExec?.host ?? globalExec?.host;
  return nodeHost !== "deny" || host === "node";
}

/**
 * The reach of a set of tool names the agent may use this turn, discoverable
 * ones included (a tool it can load is a tool it can reach).
 */
export function resolveSidekickReach(params: {
  toolNames: ReadonlySet<string>;
  execReachesNode: boolean;
}): SidekickReach {
  const { toolNames } = params;
  return {
    computers: (toolNames.has("exec") && params.execReachesNode) || toolNames.has("oc_nodes"),
    browsers: toolNames.has("oc_browser"),
  };
}

/**
 * The Sidekick entries this turn writes into its chat, usually none.
 *
 * `transcriptMessages` is the chat's history as the transcript holds it, typed
 * metadata intact (the runner hands it to the prompt build's context phase).
 * Without it there is no telling what the chat was already told, and writing
 * blind would restate every line on every turn, so nothing is written.
 */
export function resolveSidekickLineEntries(
  params: SidekickTurn & {
    transcriptMessages: readonly unknown[] | undefined;
    reach: SidekickReach;
  },
): SidekickLineEntry[] {
  if (!params.transcriptMessages || !params.sessionKey) {
    return [];
  }
  if (!params.reach.computers && !params.reach.browsers) {
    return [];
  }
  if (sidekickLinesWithheld(params)) {
    return [];
  }
  const nodes = listSidekickLineNodes();
  const reachable = nodes.filter((node) =>
    node.surface === "browser" ? params.reach.browsers : params.reach.computers,
  );
  const otherConnectedNodeIds = new Set(nodes.filter((node) => !reachable.includes(node)).map((node) => node.nodeId));
  return planSidekickLineEntries({ messages: params.transcriptMessages, nodes: reachable, otherConnectedNodeIds });
}
