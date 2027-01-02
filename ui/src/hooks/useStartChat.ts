// Start a chat for one job: the one way a surface opens a new conversation with
// an agent, in a Project, already running a prompt, with the skills the job
// needs.
//
// The session key is minted up front and, when a Project is named, the session
// is assigned to it before the chat mounts, so the first message cannot race
// the operator's current Project selection (the update walkthrough and the new
// Project dialog both depend on that). The header follows the chat into that
// Project. The prompt and skills ride router state into the fresh chat
// (lib/chatKickoff.ts), the prompt is sent once on the empty session, and the
// skills go with it as `sessionOverrides.skills`, which the runtime pins into
// the session before the first turn (runtime/src/sessions/start-skills.ts).
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

import { noteChatStartedFromList } from "@/components/sidebar/recent-chats/list-hold";
import { useGateway } from "@/gateway/hooks";
import { useSelectProjectForNavigation } from "@/hooks/useProjectAwareNavigate";
import { createChatKickoffSessionKey, navigateToChatKickoff } from "@/lib/chatKickoff";
import { assignInitialSessionProject } from "@/monitors/projects";

export interface StartChatOptions {
  /** The text sent as the operator's first message. */
  prompt: string;
  /** The agent to talk to; omitted means `main`. */
  agentId?: string;
  /** The Project the chat belongs to, assigned before the chat opens. */
  projectId?: string;
  /** Skills the agent starts with, pinned silently before the first turn. */
  skills?: string[];
  /** Send the prompt as a hidden kickoff: only the agent's reply shows. */
  hidden?: boolean;
  /** Starter chat id from Things to try; marked used once the first send is accepted. */
  starterId?: string;
  /** Icon reference (`lucide:<name>`) applied to the new chat once accepted. */
  picture?: string;
}

/** Returns `startChat(options)`, which resolves once the chat has been opened, and rejects if the Project assignment fails. */
export function useStartChat(): (options: StartChatOptions) => Promise<void> {
  const gateway = useGateway();
  const navigate = useNavigate();
  const selectProjectForNavigation = useSelectProjectForNavigation();

  return useCallback(
    async ({ prompt, agentId, projectId, skills, hidden, starterId, picture }: StartChatOptions) => {
      const sessionKey = createChatKickoffSessionKey(agentId);
      if (starterId) noteChatStartedFromList(sessionKey);
      if (projectId) {
        await assignInitialSessionProject(gateway, sessionKey, projectId);
        selectProjectForNavigation(projectId);
      }
      navigateToChatKickoff(navigate, prompt, agentId, { sessionKey, hidden, skills, starterId, picture });
    },
    [gateway, navigate, selectProjectForNavigation],
  );
}
