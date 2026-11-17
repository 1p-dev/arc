// The Memories page's New: a chat with main that is already making a Memory Space.
//
// A Memory Space is made through a short conversation and the `memory_system_create` tool, which the
// `memory-system` skill drives (it asks what the operator wants to remember, then who reads it, and writes
// the README). So New opens a fresh chat, in the project the page is showing, with that skill pinned and the
// operator's first message already sent, and main answers with its first question. It used to copy a prompt to
// the clipboard and drop the operator on the blank home chat, which read as "does nothing, just returns to
// homepage" (Frank, 17 Nov 2026). The one way a surface opens a chat for a job is `useStartChat`.
import { useCallback } from "react";
import { toast } from "sonner";

import { useProject } from "@/contexts/ProjectContext";
import { useStartChat } from "@/hooks/useStartChat";

/** The operator's first message in the chat New opens. */
export const NEW_MEMORY_SPACE_PROMPT = "I'd like to create a new Memory Space.";
/** The skill pinned into that chat (runtime/assets/skills/memory-system); a test pins that it ships. */
export const NEW_MEMORY_SPACE_SKILL = "memory-system";

/** Returns `startNewSpace()`, which opens the chat, and says so with a toast when it cannot. */
export function useNewMemorySpace(): () => Promise<void> {
  const startChat = useStartChat();
  const { enabled, allProjects, scopeProjectId } = useProject();
  // A chosen project is where the chat, and so the Space it makes, belongs. Under All projects the chat is
  // not put in one: the skill asks whether the Space is for one project or for everywhere.
  const projectId = enabled && !allProjects ? scopeProjectId : undefined;

  return useCallback(async () => {
    try {
      await startChat({
        prompt: NEW_MEMORY_SPACE_PROMPT,
        agentId: "main",
        projectId,
        skills: [NEW_MEMORY_SPACE_SKILL],
      });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Could not start the new Memory Space chat.");
    }
  }, [projectId, startChat]);
}
