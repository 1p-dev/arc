import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { CallLanguagePicker } from "@/components/voice/CallLanguagePicker";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/**
 * All chats › Voice › All agents: what reaches every agent's calls and voice, not only the chat's agent's. The
 * language calls are spoken in, kept in this browser (`VoiceSettings.sttLanguage`, which the Voice Harness's call
 * profile sets too), and the way to the Voice Models lists, which voice every agent with no voice of its own.
 */
export default function VoiceAllAgentsPage() {
  const { settings, update } = useVoiceSettings();

  return (
    <section aria-label="All agents" data-voice-all-agents className="space-y-3">
      <p className="text-xs leading-[18px] text-muted-foreground" data-voice-all-agents-scope>
        For every agent&apos;s calls and voice.
      </p>
      <div className={SECTION_LIST_CLASS}>
        <ChatWideSettingRow
          title="Call language"
          help="The language you speak on calls. Automatic leaves it to each agent's voice settings, then English. Kept in this browser."
          control={(titleId) => (
            <CallLanguagePicker
              labelledBy={titleId}
              value={settings.sttLanguage}
              onChange={(sttLanguage) => update({ sttLanguage })}
            />
          )}
        />
        <ChatWideSettingRow
          title="Voice lists"
          help="The voices and models an agent with no voice of its own speaks and listens with, in order."
          control={() => (
            <Button asChild variant="outline" size="sm" className="h-8 text-xs">
              <Link to="/admin/voice">Voice Models</Link>
            </Button>
          )}
        />
      </div>
    </section>
  );
}
