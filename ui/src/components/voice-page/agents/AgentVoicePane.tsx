import { ChevronLeft } from "lucide-react";
import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import type { AgentEntry } from "@/monitors/agents";
import { VOICE_PAGE_PATH, VOICE_SERVICES_PATH } from "../voice-page-tabs";
import { ReadFailed } from "../ReadFailed";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { setByAsking, voiceNotesSentence } from "./agent-voice-words";
import { AgentCallRow } from "./AgentCallRow";
import { AgentFace } from "./AgentFace";
import { AgentVoiceRow } from "./AgentVoiceRow";
import { notVoiced, voiceIsSetHere } from "./not-voiced";
import { NotVoicedNotice } from "./NotVoicedNotice";
import { useAgentVoiceNow } from "./useAgentVoiceNow";

/** One agent's pane on the Voice page: its voice, what happens when you call it, and who hears your voice notes. */
export function AgentVoicePane({ agent }: { agent: AgentEntry }) {
  const name = agent.name ?? agent.id;
  const reason = notVoiced(agent);
  return (
    <section aria-label={name} data-agent-voice-pane={agent.id} className="flex flex-col gap-4">
      {/* Where the list and the pane take turns, the way back to the list. */}
      <Link
        to={VOICE_PAGE_PATH}
        className="inline-flex min-h-8 items-center gap-0.5 self-start text-xs font-medium text-muted-foreground hover:text-foreground lg:hidden [@media(pointer:coarse)]:min-h-11"
      >
        <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
        Agents
      </Link>
      <div className="flex items-center gap-3">
        <AgentFace agent={agent} className="h-10 w-10" />
        <h2 className="min-w-0 truncate text-xl font-semibold leading-tight text-foreground">{name}</h2>
      </div>
      {reason ? <NotVoicedNotice reason={reason} /> : null}
      {voiceIsSetHere(reason) ? (
        <AgentVoiceSettings key={agent.id} agentId={agent.id} name={name} inChats={!reason} />
      ) : null}
    </section>
  );
}

function AgentVoiceSettings({ agentId, name, inChats }: { agentId: string; name: string; inChats: boolean }) {
  const now = useAgentVoiceNow(agentId);
  const showLoading = useDelayedTrue(now.voice.loading, LOADER_DELAY_MS);
  if (now.voice.loading) {
    return (
      <div aria-busy="true" className="min-h-40 space-y-2">
        {showLoading ? (
          <>
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-40 w-full rounded-xl" />
          </>
        ) : null}
      </div>
    );
  }
  if (now.voice.readFailed) {
    return <ReadFailed onRetry={now.voice.readAgain}>The voice of {name} could not be read.</ReadFailed>;
  }
  const asked = setByAsking(now.voice.config, now.callsSpeakWith);
  return (
    <>
      {now.answersFailed ? (
        <ReadFailed onRetry={now.readAnswersAgain}>What {name} uses now could not be read.</ReadFailed>
      ) : null}
      <div className={SECTION_LIST_CLASS}>
        <AgentVoiceRow agentName={name} now={now} />
        {inChats ? <AgentCallRow agentName={name} now={now} /> : null}
        <VoiceSettingRow
          name="voice-notes"
          title="Voice notes you send it"
          help={voiceNotesSentence(now.answers) ?? (now.answersFailed ? "Who turns them into text could not be read." : undefined)}
          control={
            <Button asChild variant="outline" size="sm" className="h-8 text-xs [@media(pointer:coarse)]:min-h-11">
              <Link to={VOICE_SERVICES_PATH}>Services</Link>
            </Button>
          }
        />
        {asked.length > 0 ? (
          <VoiceSettingRow name="set-by-asking" title="Also set for this agent" help="Changed by asking it in a chat.">
            <dl className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs leading-[18px]">
              {asked.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 break-words text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          </VoiceSettingRow>
        ) : null}
      </div>
      {inChats ? (
        <p className="text-xs leading-[18px] text-muted-foreground">
          To change its speed or speaking style, ask {name} in a chat.
        </p>
      ) : null}
    </>
  );
}
