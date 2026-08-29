import type { TeamChatPostFn, TeamChatSendFn } from "./teammate-post.js";

type TeamChatChain = { id: string; hop: number };

type TeammateRuntimeContext = {
  messageChannel?: string;
  agentAccountId?: string;
  messageTo?: string;
  messageThreadId?: string | number;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  teamChatChain?: TeamChatChain;
};

type RuntimeSend = (
  params: Parameters<TeamChatSendFn>[0] & {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
    groupId?: string;
    groupChannel?: string;
    groupSpace?: string;
    teamChatChain?: TeamChatChain;
  },
) => ReturnType<TeamChatSendFn>;

type RuntimePost = (
  params: Parameters<TeamChatPostFn>[0] & { teamChatChain?: TeamChatChain },
) => ReturnType<TeamChatPostFn>;

export function bindTeammateSend(
  send: RuntimeSend,
  context: TeammateRuntimeContext,
): TeamChatSendFn {
  return (params) =>
    send({
      ...params,
      channel: context.messageChannel,
      accountId: context.agentAccountId,
      to: context.messageTo,
      threadId: context.messageThreadId,
      groupId: context.groupId ?? undefined,
      groupChannel: context.groupChannel ?? undefined,
      groupSpace: context.groupSpace ?? undefined,
      teamChatChain: context.teamChatChain,
    });
}

export function bindTeammatePost(
  post: RuntimePost,
  context: TeammateRuntimeContext,
): TeamChatPostFn {
  return (params) => post({ ...params, teamChatChain: context.teamChatChain });
}
