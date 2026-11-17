// The Memories page's New: a chat with main that is already making a Memory Space.
//
// A Memory Space is made through a short conversation and the `memory_system_create` tool, which the
// `memory-system` skill drives (it asks what the operator wants to remember, then who reads it, and writes
// the README). So New opens a fresh chat, in the project the page is showing, with that skill pinned and the
// operator's first message already sent, and main answers with its first question. It used to copy a prompt to
// the clipboard and drop the operator on the blank home chat, which read as "does nothing, just returns to
// homepage" (Frank, 17 Nov 2026). The one way a surface opens a chat for a job is `useStartChat`.
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useProject } from "@/contexts/ProjectContext";
import { useStartChat } from "@/hooks/useStartChat";

/** The operator's first message in the chat New opens. */
export const NEW_MEMORY_SPACE_PROMPT = "I'd like to create a new Memory Space.";
/** The skill pinned into that chat (runtime/assets/skills/memory-system); a test pins that it ships. */
export const NEW_MEMORY_SPACE_SKILL = "memory-system";

/**
 * Returns `start()`, which opens the chat and says so with a toast when it cannot, and `busy`: true until the
 * page's project scope is known (a chat started before that would not be put in the project the operator
 * chose) and while a start is under way (a second press would open a second chat). A button disables on it.
 */
export function useNewMemorySpace(): { start: () => Promise<void>; busy: boolean } {
  const startChat = useStartChat();
  const { enabled, ready, allProjects, scopeProjectId } = useProject();
  const [starting, setStarting] = useState(false);
  // A chosen project is where the chat, and so the Space it makes, belongs. Under All projects the chat is
  // not put in one, so the runtime files it under the Default Project, and the Space follows its chat.
  const projectId = enabled && !allProjects ? scopeProjectId : undefined;

  const start = useCallback(async () => {
    setStarting(true);
    try {
      await startChat({
        prompt: NEW_MEMORY_SPACE_PROMPT,
        agentId: "main",
        projectId,
        skills: [NEW_MEMORY_SPACE_SKILL],
      });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Could not start the new Memory Space chat.");
      setStarting(false);
    }
    // On success the page is left for the chat, so there is nothing to put back.
  }, [projectId, startChat]);

  return { start, busy: starting || !ready };
}
