/**
 * The chat a page's "start a chat" button opens, for a gallery that drives such a button (`gallery-project-lists.tsx`
 * mounts it at `/chat/*`, where `useStartChat` sends the operator). It reads the kickoff the page left in router state
 * (`lib/chatKickoff.ts`) and shows the real chat thread (`Thread`) with the operator's first message in it, as the app
 * sends it on arrival, and under it a stand-in for main's first line. Nothing here talks to a runtime: the reply is the
 * first question the `memory-system` skill tells main to ask, written out so a shot shows the chat as it opens. The
 * kickoff itself (the text and the pinned skills) is on `[data-gallery-kickoff]` as JSON, for a test to read. Nothing here
 * ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import type { ThreadMessageLike } from "@assistant-ui/react";
import Thread from "../src/components/assistant-ui/thread";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { useIsMobile } from "../src/hooks/use-mobile";
import type { ChatKickoffState } from "../src/lib/chatKickoff";
import { GalleryChat } from "./gallery-shell-thread";

/** The first question of the `memory-system` skill's short conversation, as main asks it. */
const FIRST_LINE = "What would you like to remember in it?";

export function KickoffChat() {
  const kickoff = (useLocation().state as ChatKickoffState | null)?.kickoff;
  const isMobile = useIsMobile();
  const messages = useMemo<ThreadMessageLike[]>(
    () =>
      kickoff
        ? [
            { id: "u1", role: "user", content: [{ type: "text", text: kickoff.text }], createdAt: new Date() },
            {
              id: "a1",
              role: "assistant",
              content: [{ type: "text", text: FIRST_LINE }],
              createdAt: new Date(),
              status: { type: "complete", reason: "stop" },
            },
          ]
        : [],
    [kickoff],
  );
  return (
    <div className="flex h-dvh flex-col" data-gallery-kickoff={JSON.stringify(kickoff ?? null)}>
      <VoiceSettingsProvider>
        <ChatModelProvider agentId="main">
          <GalleryChat messages={messages}>
            <Thread compact={isMobile} placeholder="Write to Mai..." />
          </GalleryChat>
        </ChatModelProvider>
      </VoiceSettingsProvider>
    </div>
  );
}
