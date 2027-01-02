/**
 * `remote_send`: how a SANDBOXED agent answers the other side of a chat another
 * Player One instance opened.
 *
 * Operator, 2026-09-23: "for sandboxed agents make a remote-send tool then,
 * which is a wrapped teammate, or simply a new tool that does that". A shared
 * chat is a team chat: the agent's ordinary reply stays with its operator and
 * only an explicit send crosses (`a2a/conversation/hosted-turn.ts`,
 * `a2aHostedCrossing`). An ordinary agent sends with `teammate` to the chat's
 * own key. A jailed agent has no `teammate` and must not get one, because
 * `teammate` names other agents, sessions and threads. This tool names none of
 * them, only (with `to`) a party of this chat.
 *
 * IT IS THE SAME SEND. The route is the run's OWN session key, from the trusted
 * tool options and never from an argument, handed to the arm the `teammate`
 * path uses (`agents/team-chat/hosted-peer-send.ts`). So the row it writes,
 * the late-send poke, the refusal when nothing can reach them and the
 * `a2a-undelivered` line after are that arm's, unchanged. Files do not travel
 * on that send, so this takes none: `message` is the whole of it.
 *
 * ITS ONE ADDRESS IS A PARTY OF THIS CHAT. In a chat with several other sides
 * (a team room) `to` names one by its contact handle; the arm resolves it
 * among this chat's own conversations and nowhere else, so it cannot reach a
 * chat, an agent or a session.
 *
 * IT OPENS NOTHING ELSE. In any chat that is not a connection chat the arm
 * answers "not mine" and this refuses in words. It is offered only in a jailed
 * agent's connection chat (`a2aHostedChatOffersRemoteSend`, read by the turn's
 * tool list), so the refusal is the backstop, not the gate.
 */
import { Type } from "@sinclair/typebox";
import { A2A_REMOTE_SEND_TOOL } from "../../a2a/conversation/hosted-turn.js";
import { teamChatTurnChain } from "../../sessions/team-chat-turn-chain.js";
import {
  normalizeTeamChatCausalChain,
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  type TeamChatCausalChain,
} from "../../sessions/team-chat.js";
import { answerHostedPeerSend, type HostedPeerSendDeps } from "../team-chat/hosted-peer-send.js";
import { type AnyAgentTool, jsonResult, textResult } from "./common.js";

export const REMOTE_SEND_TOOL_NAME = A2A_REMOTE_SEND_TOOL;

const RemoteSendToolSchema = Type.Object({
  message: Type.String({
    description:
      "What the other side reads. It leaves this instance: write it for them, and keep this instance out of it.",
  }),
  to: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Whom it is for: the handle in their tag, like c-7kq2. Needed only when this chat has more than one other side.",
    }),
  ),
});

/** Every chat that is not a connection chat another instance opened. */
const NOT_A_CONNECTION_CHAT =
  "remote_send only works in a chat another Arc instance opened with you, and this chat is not one. Answer here as usual.";

export type RemoteSendToolOptions = {
  /** The run's own session key: the only route this tool can take. */
  sessionKey?: string;
  /** The run's team-chat chain, bounded exactly as a `teammate` send is. */
  teamChatChain?: TeamChatCausalChain;
};

export function createRemoteSendTool(options: RemoteSendToolOptions = {}, deps?: HostedPeerSendDeps): AnyAgentTool {
  return {
    label: "Remote send",
    name: REMOTE_SEND_TOOL_NAME,
    description:
      "Send a message to the other side of this chat: whoever on another Arc instance is in it. Only what you send with this reaches them; your ordinary reply stays here with your operator. With one other side there is nothing to name; with several, name who with to.",
    parameters: RemoteSendToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const params = (rawArgs ?? {}) as Record<string, unknown>;
      const route = options.sessionKey?.trim() ?? "";
      const ownChain = normalizeTeamChatCausalChain(options.teamChatChain);
      const chain = route ? teamChatTurnChain(route, ownChain) : ownChain;
      if (chain && chain.hop >= TEAM_CHAT_MAX_CAUSAL_HOPS) {
        return jsonResult({
          status: "error",
          code: "team_chat_causal_hop_limit",
          error: `This team-chat chain reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit. A new independent turn can continue the conversation.`,
          chain,
          maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
          hopsRemaining: 0,
        });
      }
      const answer = route
        ? answerHostedPeerSend({
            action: "send",
            args: {
              sessionKey: route,
              message: params.message,
              ...(typeof params.to === "string" ? { to: params.to } : {}),
            },
            context: { requesterSessionKey: route },
            deps,
          })
        : ({ kind: "local" } as const);
      if (answer.kind === "local") {
        return jsonResult({ status: "error", error: NOT_A_CONNECTION_CHAT });
      }
      if (answer.kind === "refused") {
        return jsonResult({ status: "error", error: answer.error });
      }
      // The shape `teammate` answers a send with (`team-chat/runtime.ts`,
      // `publicResult`): the descriptor rides the details, where the session
      // guard writes the row and takes it off before the model sees the result.
      return textResult(JSON.stringify(answer.payload, null, 2), {
        ...answer.payload,
        teamChatMessages: answer.teamChatMessages,
      });
    },
  };
}
