import { useId } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import type { ChatSettingsPageProps } from "../contract";
import { PlaybackSpeedRow } from "./PlaybackSpeedRow";

/**
 * All chats › Messages: what every chat does with the messages that come and go: the speed voice messages play at,
 * gathered from a player's speed button, which still sets it, and kept in this browser. The chat's agent's own voice,
 * which stood first here, has a page of its own, All chats › Voice (Frank, 2026-11-15: "make a voice menu item"). The
 * warning before sending something that looks like a key moved to Security (Frank, 2026-11-15:
 * "Display/Messages/Security"). Recording, and whether an agent answers aloud (Speak back), stay in the voice options
 * beside the chat input.
 */
export default function AllChatsMessagesPage(_props: ChatSettingsPageProps) {
  const voiceHeading = useId();

  return (
    <div data-all-chats-messages className="space-y-10">
      <section aria-labelledby={voiceHeading} className="space-y-3">
        <SubsectionHeader
          headingId={voiceHeading}
          title="Voice messages"
          description="Recording, and whether an agent answers aloud, are in All chats › Voice and in the voice options beside the chat input."
        />
        <div className={SECTION_LIST_CLASS}>
          <PlaybackSpeedRow />
        </div>
      </section>
    </div>
  );
}
