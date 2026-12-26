import { useId } from "react";
import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { AgentEntry } from "@/monitors/agents";
import { agentVoicePath } from "../voice-page-tabs";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { AgentVoiceSummaryRow } from "./AgentVoiceSummaryRow";
import { notVoiced, voiceIsSetHere } from "./not-voiced";
import { NotVoicedNotice } from "./NotVoicedNotice";

/** The agent page's Settings › Voice: its voice with Change, and the way to its pane on the Voice page. */
export function AgentVoiceSection({ agent }: { agent: AgentEntry }) {
  const headingId = useId();
  const name = agent.name ?? agent.id;
  const reason = notVoiced(agent);
  return (
    <section aria-labelledby={headingId} data-agent-voice-section className="max-w-3xl space-y-4">
      <SectionHeader headingId={headingId} title="Voice" description="What it sounds like, in every chat." />
      {reason ? <NotVoicedNotice reason={reason} /> : null}
      {voiceIsSetHere(reason) ? (
        <div className={SECTION_LIST_CLASS}>
          <AgentVoiceSummaryRow key={agent.id} agentId={agent.id} name={name} calls={!reason} />
          <VoiceSettingRow
            name="agent-voice-more"
            title="Everything else about its voice"
            help={reason ? "What is set for it, on the Voice page." : "What happens when you call it, and who hears your voice notes."}
            control={
              <Button asChild variant="outline" size="sm" className="h-8 text-xs [@media(pointer:coarse)]:min-h-11">
                <Link to={agentVoicePath(agent.id)}>Open</Link>
              </Button>
            }
          />
        </div>
      ) : null}
    </section>
  );
}
