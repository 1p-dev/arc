import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { VOICE_YOU_PATH } from "@/components/voice-page/voice-page-tabs";
import type { ChatSettingsPageProps } from "../contract";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/**
 * All chats › Messages: the way to how voice messages are recorded and how fast they play, which are set once for this
 * browser on the Voice page. The warning before sending something that looks like a key is on Security.
 */
export default function AllChatsMessagesPage(_props: ChatSettingsPageProps) {
  return (
    <div data-all-chats-messages className={SECTION_LIST_CLASS}>
      <ChatWideSettingRow
        title="Voice messages"
        help="How fast they play, and how you record them, are with your other voice settings. In this browser."
        control={() => (
          <Button asChild variant="outline" size="sm" className="h-8 text-xs [@media(pointer:coarse)]:min-h-11">
            <Link to={VOICE_YOU_PATH} aria-label="Open your voice settings">
              Open
            </Link>
          </Button>
        )}
      />
    </div>
  );
}
