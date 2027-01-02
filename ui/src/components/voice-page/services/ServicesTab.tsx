import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { rowBilling } from "@/components/settings/model-lists/kind-rows";
import { useKindOffInPool } from "@/components/settings/model-lists/kind-pool";
import { useVoiceModels } from "@/components/settings/voice-model-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useVoiceConnections } from "@/hooks/useVoiceConnections";
import {
  CALL_TURN_PAUSE_LABEL,
  CALL_TURN_PAUSES,
  DEFAULT_CALL_TURN_PAUSE,
  type CallTurnPause,
} from "@/lib/call-turn-pause";
import { useAgentList } from "@/monitors/hooks";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { builtInVoiceName, noVoiceAccount } from "../agents/agent-voice-words";
import { notVoiced } from "../agents/not-voiced";
import { useProviderVoices } from "../agents/useProviderVoices";
import { useStandardVoice } from "../agents/useStandardVoice";
import { VoiceGroup } from "../VoiceGroup";
import { voiceServicePartOf, type VoiceServicePart } from "../voice-page-tabs";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { ServiceRow } from "./ServiceRow";
import { AllowedOnCallsLists, FastCallLists, SpeaksLists, TextLists } from "./ServiceLists";
import { allowedOnCalls, fastCallsNow, serviceName, servingServices, speaksSentence, textNow } from "./service-words";
import { useCallTurnPause } from "./useCallTurnPause";
import { VoiceChecksRow } from "./VoiceChecksRow";

const SERVICES_ASSIST = defineAssist({
  id: "voice-services",
  title: "Voice",
  coverage: {
    level: "partial",
    notes:
      "The assistant explains the services and can set a service's model or the order with the models tool, asking the " +
      "operator where its role needs it. Turning on a service that bills, and running the checks, are the operator's.",
  },
  summary:
    "Admin → Voice → Services: what every agent on the installation shares. What speaks (the standard voice), What " +
    "turns speech into text (voice notes; dictation and calls), and How calls work: the kind of call for agents " +
    "without a choice of their own, the live model fast calls run on, the pause before your turn ends, the services " +
    "allowed on calls, and whether calls can connect. Each row says what it uses now, how that bills and what takes " +
    "over if it can't; Change opens the full order, the switches and each service's model.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice",
    placeholder: "Ask about voice services…",
    greeting: "I can explain which services speak and listen for your agents, and help you change them.",
  },
  prompts: [
    {
      id: "explain-voice-services",
      label: "Explain my voice services",
      prompt:
        "Explain my voice services: which one speaks for my agents, which turns speech into text, how calls work, and what takes over when one can't serve.",
    },
    {
      id: "voice-not-working",
      label: "Why isn't voice working?",
      prompt: "Go through my voice checks: which one fails, and what do I need to fix to get calls working?",
    },
  ],
});

const LOGO = "size-9 border border-border";

function Logo({ row }: { row: PurposeListRow | undefined }) {
  return row ? <ProviderLogo providerId={row.provider} name={serviceName(row)} className={LOGO} /> : null;
}

/** Voice > Services: what every agent on the installation shares, each in a sentence with the full settings behind Change. */
export function ServicesTab() {
  useAssistDefinition(SERVICES_ASSIST, "tab");
  const [params, setParams] = useSearchParams();
  const open = voiceServicePartOf(params.get("open"));
  const toggle = (part: VoiceServicePart) =>
    setParams(
      (had) => {
        const next = new URLSearchParams(had);
        if (open === part) next.delete("open");
        else next.set("open", part);
        return next;
      },
      { replace: true },
    );

  const state = useVoiceModels();
  const { purposes, loading, error, refresh, saving } = state;
  const showLoading = useDelayedTrue(loading && !purposes, LOADER_DELAY_MS);
  const pause = useCallTurnPause();
  const offInPool = useKindOffInPool();
  const { connections, connected } = useVoiceConnections();
  const noAccount = noVoiceAccount({ services: { known: connections.length > 0, connections }, providers: connected });

  const speech = { lists: purposes?.purposes.speech?.lists, offIn: offInPool("spoken-replies") };
  const roster = useAgentList();
  const voiced = useMemo(() => roster.filter((agent) => !notVoiced(agent)).map((agent) => agent.id), [roster]);
  // Asked again when the order, a switch or a model of what speaks changes.
  const standard = useStandardVoice(
    voiced,
    JSON.stringify([speech.offIn, speech.lists?.routable.map((entry) => [entry.key, entry.usable]), purposes?.liveVoice, purposes?.callMode]),
  );
  const speaksNow = servingServices(speech)[0];
  // Only a service calls can run on lists its voices; the free one, for replies alone, has none to name.
  const voices = useProviderVoices(
    standard.provider === speaksNow?.provider && speaksNow?.uses?.includes("calls-speaking") ? standard.provider : undefined,
  );

  if (!purposes) {
    return error ? (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
        The voice services could not be read: {error}
        <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void refresh()}>
          Try again
        </Button>
      </div>
    ) : (
      <div aria-busy="true" className="min-h-40 max-w-3xl space-y-8">
        {showLoading ? [0, 1, 2].map((key) => <Skeleton key={key} className="h-20 w-full rounded-xl" />) : null}
      </div>
    );
  }

  const standardName =
    standard.voice && standard.provider === speaksNow?.provider
      ? (voices.find((voice) => voice.voiceId === standard.voice)?.name ?? builtInVoiceName(standard.voice))
      : undefined;
  const text = textNow(
    { lists: purposes.purposes.transcription?.lists, offIn: offInPool("transcription") },
    { lists: purposes.purposes["realtime-transcription"]?.lists, offIn: offInPool("call-listening") },
  );
  const fast = fastCallsNow({
    lists: purposes.purposes["realtime-voice"]?.lists,
    offIn: offInPool("realtime"),
    callsOffIn: offInPool("live-voice"),
    noAccount,
  });
  const mode = purposes.callMode ?? "chained";
  const row = (part: VoiceServicePart) => ({ part, open: open === part, onToggle: toggle });

  return (
    <div className="max-w-3xl space-y-8">
      <VoiceGroup title="What speaks" description="The standard voice, for every agent without a voice of its own.">
        <ServiceRow
          {...row("speaks")}
          changes="what speaks"
          title={speaksNow ? `${serviceName(speaksNow)}${standardName ? `, as ${standardName}` : ""}` : "Nothing speaks now"}
          mark={speaksNow ? <BillingChip phrase={rowBilling(speaksNow)} /> : null}
          help={speaksSentence(speech, connections.length > 0 && !noAccount ? standard.callsSpeakOn : undefined)}
          leading={<Logo row={speaksNow} />}
        >
          <SpeaksLists state={state} />
        </ServiceRow>
      </VoiceGroup>

      <VoiceGroup title="What turns speech into text">
        <ServiceRow
          {...row("text")}
          changes="what turns speech into text"
          title={text.title}
          mark={text.services.length === 1 ? <BillingChip phrase={rowBilling(text.services[0])} /> : null}
          help={text.help}
          leading={<Logo row={text.services[0]} />}
        >
          <TextLists state={state} />
        </ServiceRow>
      </VoiceGroup>

      <VoiceGroup title="How calls work">
        <VoiceSettingRow
          name="kind-of-call"
          title="Kind of call"
          help="For agents without a choice of their own. Standard: the agent itself answers. Fast: a live model talks for it."
          control={
            <SegmentedFilter<"chained" | "realtime">
              label="Kind of call"
              value={mode}
              disabled={saving !== null}
              options={[
                { value: "chained", label: "Standard" },
                { value: "realtime", label: "Fast" },
              ]}
              onChange={(next) => {
                if (next !== mode) state.setCallMode(next);
              }}
              onCard
            />
          }
        />
        <ServiceRow
          {...row("fast-calls")}
          changes="the live model of fast calls"
          title={fast.title}
          mark={fast.lead ? <BillingChip phrase={rowBilling(fast.lead)} /> : null}
          help={fast.help}
          leading={<Logo row={fast.lead} />}
        >
          <FastCallLists state={state} />
        </ServiceRow>
        <VoiceSettingRow
          name="turn-pause"
          title="Pause before your turn ends"
          help="How long you can stop talking before the agent answers."
          control={
            <SegmentedFilter<CallTurnPause>
              label="Pause before your turn ends"
              value={pause.pause ?? DEFAULT_CALL_TURN_PAUSE}
              options={CALL_TURN_PAUSES.map((value) => ({ value, label: CALL_TURN_PAUSE_LABEL[value] }))}
              onChange={(next) => void pause.choose(next)}
              disabled={pause.pause === null || pause.saving}
              onCard
            />
          }
        >
          {pause.problem ? (
            <p role="alert" className="text-xs leading-[18px] text-destructive">
              {pause.problem === "read" ? "The pause could not be read." : "That could not be changed. Try again."}
            </p>
          ) : null}
        </VoiceSettingRow>
        <ServiceRow
          {...row("allowed")}
          changes="the services allowed on calls"
          title="Services allowed on calls"
          help={allowedOnCalls(purposes.liveVoice?.lists, noAccount)}
        >
          <AllowedOnCallsLists state={state} />
        </ServiceRow>
        <VoiceChecksRow open={open === "checks"} onToggle={toggle} />
      </VoiceGroup>

      <p className="text-xs leading-[18px] text-muted-foreground">
        Connect a service in{" "}
        <Link to="/admin/accounts" className="font-medium text-primary underline underline-offset-2">
          Accounts &amp; Pools
        </Link>
        . Telephone numbers are in{" "}
        <Link to="/admin/phone-lines" className="font-medium text-primary underline underline-offset-2">
          Phone lines
        </Link>
        .
      </p>
    </div>
  );
}
