import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import { CallLanguagePicker } from "@/components/voice/CallLanguagePicker";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import {
  CALL_TURN_PAUSE_LABEL,
  CALL_TURN_PAUSES,
  DEFAULT_CALL_TURN_PAUSE,
  type CallTurnPause,
} from "@/lib/call-turn-pause";
import { ChatWideSettingRow } from "./ChatWideSettingRow";
import { useCallTurnPause } from "./useCallTurnPause";

/**
 * All chats › Voice › All agents: what reaches every agent's calls and voice, not only the chat's agent's. The
 * language calls are spoken in, kept in this browser (`VoiceSettings.sttLanguage`, which the Voice Harness's call
 * profile sets too), the pause before the person's turn ends on a call, kept for the installation
 * (`agents.defaults.callTurnPause`), and the way to the Voice Models lists, which voice every agent with no voice of
 * its own.
 */
export default function VoiceAllAgentsPage() {
  const { settings, update } = useVoiceSettings();
  const turnPause = useCallTurnPause();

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
          title="Pause before your turn ends"
          help="How long you can stop speaking on a call before the agent takes it that you have finished. Normal is about a second; Long gives you time to think mid-sentence. For every call on this installation."
          control={() => (
            <SegmentedFilter<CallTurnPause>
              label="Pause before your turn ends"
              value={turnPause.pause ?? DEFAULT_CALL_TURN_PAUSE}
              options={CALL_TURN_PAUSES.map((value) => ({ value, label: CALL_TURN_PAUSE_LABEL[value] }))}
              onChange={(next) => void turnPause.choose(next)}
              disabled={turnPause.pause === null || turnPause.saving}
              onCard
            />
          )}
        >
          {turnPause.problem ? (
            <p role="alert" className="text-xs leading-[18px] text-destructive" data-call-turn-pause-problem>
              {turnPause.problem === "read" ? "The pause could not be read." : "That could not be changed. Try again."}
            </p>
          ) : null}
        </ChatWideSettingRow>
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
