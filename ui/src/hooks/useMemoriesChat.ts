// A chat with main for one of the Memories page's jobs: making a Memory Space (New) and moving one to another
// provider (Copy to). Each job is an agent's, driven by its skill, so the page opens a fresh chat in the project it
// is showing, with that skill pinned and the operator's first message already sent, and main answers with its
// first step. The one way a surface opens a chat for a job is `useStartChat`.
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useProject } from "@/contexts/ProjectContext";
import { useStartChat } from "@/hooks/useStartChat";

/**
 * Returns `start(prompt, skills)`, which opens the chat and says so with a toast (`failure` when the error has no
 * words of its own) when it cannot, and `busy`: true until the page's project scope is known (a chat started before
 * that would not be put in the project the operator chose) and while a start is under way (a second press would
 * open a second chat). A button disables on it.
 */
export function useMemoriesChat(failure: string): {
  start: (prompt: string, skills: string[]) => Promise<void>;
  busy: boolean;
} {
  const startChat = useStartChat();
  const { enabled, ready, allProjects, scopeProjectId } = useProject();
  const [starting, setStarting] = useState(false);
  // A chosen project is where the chat, and what it makes, belongs. Under All projects the chat is not put in one,
  // so the runtime files it under the Default Project.
  const projectId = enabled && !allProjects ? scopeProjectId : undefined;

  const start = useCallback(
    async (prompt: string, skills: string[]) => {
      setStarting(true);
      try {
        await startChat({ prompt, agentId: "main", projectId, skills });
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : failure);
        setStarting(false);
      }
      // On success the page is left for the chat, so there is nothing to put back.
    },
    [failure, projectId, startChat],
  );

  return { start, busy: starting || !ready };
}
