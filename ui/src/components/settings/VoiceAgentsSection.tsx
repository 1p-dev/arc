import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Loader2 } from "lucide-react";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useModelPurposes, type ModelPurposes, type PurposeVoiceDetail } from "@/gateway/modelPurposesApi";
import { liveCallSpeech, speaksOnLiveCalls } from "@/components/settings/model-lists/voice-model-rows";
import type { AccountKind } from "@/lib/accountKind";
import { listProviderVoices, listVoiceConnections } from "@/gateway/voiceGatewayApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { useAgentList } from "@/monitors/hooks";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Admin > Voice Models > Health and agents: each agent's own voice, read from
// `voice.config.get`, as a read-only table. The voice itself is set on the
// agent's page (Settings > Voice) or with the assistant's voice setup; the
// models an agent has not pinned follow the installation's voice models on
// the Speech, Transcription and Live calls tabs. A voice's gender and accent show where the provider states
// them: the catalogue's voice details for a fixed voice, the account's own
// voice labels for an ElevenLabs voice.

type AgentVoice = {
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
  sttProvider?: string;
  sttModel?: string;
  narrationModel?: string;
  realtimeMode?: boolean;
  /** The agent's call mode (voice routing phase 3); an older file's realtimeMode true reads as realtime. */
  callMode?: "chained" | "realtime";
};

type VoiceLabel = { gender?: string; accent?: string };

/**
 * Whether the account's plan lets the agent's voice speak, as the runtime
 * reads it for `voice.config.get` with `checkPlan` (a free ElevenLabs plan
 * refuses Voice Library voices). The message is the runtime's: what is wrong
 * and what to do.
 */
type VoicePlan = { refused: false } | { refused: true; voiceId: string; message: string };

const HEALTH_ASSIST_DEF = defineAssist({
  id: "settings-voice-health",
  title: "Voice health and agents",
  coverage: {
    level: "partial",
    notes:
      "The Voice Health checks are read-only diagnostics that run from the page. Each agent's voice is set on the " +
      "agent's page or with the voice setup tool, not here.",
  },
  summary:
    "Admin → Voice Models → Health and agents: the checks that trace the call path (tunnel configured, connected, " +
    "round-trip, the voice providers' connections), and a table of each agent's voice, the models it pins, and whether " +
    "Fast voice is on.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice health and agents",
    placeholder: "Ask about voice health or an agent's voice…",
    greeting: "I can read the voice checks with you, and explain or change an agent's voice.",
  },
  prompts: [
    {
      id: "voice-not-working",
      label: "Why isn't voice working?",
      prompt: "Walk through my voice health: which check is failing and what I need to fix to get calls working.",
    },
  ],
});

/** A voice's "female · American", from whichever source states it, or nothing. */
function labelText(label: VoiceLabel | undefined): string | undefined {
  const parts = [label?.gender, label?.accent].filter((part): part is string => Boolean(part?.trim()));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The catalogue's details for a provider's fixed voices, from its speech and realtime rows. */
function catalogueVoiceLabels(purposes: ModelPurposes | null, provider: string): Record<string, PurposeVoiceDetail> {
  const rows = [
    ...(purposes?.purposes.speech.providers ?? []),
    ...(purposes?.purposes["realtime-voice"].providers ?? []),
  ]
    .filter((entry) => entry.provider === provider)
    .flatMap((entry) => entry.rows);
  return Object.assign({}, ...rows.map((row) => row.voiceDetails ?? {}));
}

/**
 * The kind of account an agent's voice runs on at a provider ("API",
 * "Subscription" or "Included"), as models.purposes gives it for spoken
 * replies: a live call's voice reads a key of its own there, so it is that
 * key's kind, whatever the provider's chat accounts are.
 */
function voiceAccountKind(purposes: ModelPurposes | null, provider: string): AccountKind | undefined {
  return [...(purposes?.purposes.speech.providers ?? []), ...(purposes?.purposes["realtime-voice"].providers ?? [])].find(
    (entry) => (entry.settingId ?? entry.provider) === provider || entry.provider === provider,
  )?.accountKind;
}

/**
 * The model live calls speak with in place of an agent's own speech model, when
 * a call cannot stream that model (a spoken-reply row the runtime marks, such as
 * ElevenLabs' Eleven v4); undefined when calls speak with the agent's own.
 */
function liveCallsSpeakWith(purposes: ModelPurposes | null, provider: string | undefined, model: string | undefined) {
  const answer = provider ? purposes?.purposes.speech.providers.find((entry) => entry.provider === provider) : undefined;
  const pinned = answer?.rows.find((row) => row.id === model);
  return answer && pinned && !speaksOnLiveCalls(pinned) ? liveCallSpeech(answer).row?.name : undefined;
}

function PinnedModel({ id, callsWith }: { id?: string; callsWith?: string }) {
  return id ? (
    <span>
      <span className="font-mono text-xs">{id}</span>
      {callsWith ? <span className="block text-xs text-muted-foreground">Live calls speak with {callsWith}</span> : null}
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">Follows the defaults</span>
  );
}

export function VoiceAgentsSection() {
  useAssistDefinition(HEALTH_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const agents = useAgentList();
  const { purposes } = useModelPurposes();
  const [voices, setVoices] = useState<Record<string, AgentVoice> | null>(null);
  const [voicePlans, setVoicePlans] = useState<Record<string, VoicePlan | undefined>>({});
  const [accountLabels, setAccountLabels] = useState<Record<string, Record<string, VoiceLabel>>>({});

  const agentIds = useMemo(() => agents.map((agent) => agent.id).join("\n"), [agents]);

  useEffect(() => {
    if (status !== "connected" || !agentIds) return;
    let live = true;
    void Promise.all(
      agentIds.split("\n").map(async (agentId) => {
        const res = await gw.request("voice.config.get", { agentId, checkPlan: true });
        const payload: { config?: AgentVoice; voicePlan?: VoicePlan } = res.ok
          ? (res.payload as { config?: AgentVoice; voicePlan?: VoicePlan })
          : {};
        return [agentId, payload.config ?? {}, payload.voicePlan] as const;
      }),
    ).then((entries) => {
      if (!live) return;
      setVoices(Object.fromEntries(entries.map(([agentId, config]) => [agentId, config])));
      setVoicePlans(Object.fromEntries(entries.map(([agentId, , plan]) => [agentId, plan])));
    });
    return () => {
      live = false;
    };
  }, [agentIds, gw, status]);

  // The account's own labels for its voices (ElevenLabs states gender and accent), best effort.
  useEffect(() => {
    if (status !== "connected" || !voices) return;
    const providers = [...new Set(Object.values(voices).map((voice) => voice.ttsProvider).filter(Boolean))] as string[];
    let live = true;
    void listVoiceConnections(gw)
      .then(async (connections) => {
        const labels: Record<string, Record<string, VoiceLabel>> = {};
        for (const provider of providers) {
          // A provider whose connection cannot serve has no voice list to read.
          if (!connections.some((entry) => entry.provider === provider && entry.connected)) continue;
          try {
            const list = await listProviderVoices(gw, { provider });
            labels[provider] = Object.fromEntries(
              list.map((voice) => [voice.voiceId, { gender: voice.gender, accent: voice.accent }]),
            );
          } catch {
            // No labels for this provider: the table shows the voice without them.
          }
        }
        if (live) setAccountLabels(labels);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [gw, status, voices]);

  return (
    <section className="space-y-4" aria-labelledby="voice-agents-heading">
      <div>
        <h2 id="voice-agents-heading" className="text-lg font-semibold">
          Agents' voices
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The voice each agent speaks with, and the models it has chosen for itself. A model it has not chosen follows
          the lists on the Speech, Transcription and Live calls tabs. Change an agent's voice on its page.
        </p>
      </div>
      {voices === null ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading voices…
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm" aria-label="Agents' voices">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Agent</th>
                <th className="px-3 py-2 font-medium">Voice</th>
                <th className="px-3 py-2 font-medium">Speech model</th>
                <th className="px-3 py-2 font-medium">Live transcription</th>
                <th className="px-3 py-2 font-medium">Fast voice</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => {
                const voice = voices[agent.id] ?? {};
                const provider = voice.ttsProvider;
                const voiceId = voice.ttsVoiceId;
                const label =
                  provider && voiceId
                    ? labelText(catalogueVoiceLabels(purposes, provider)[voiceId] ?? accountLabels[provider]?.[voiceId])
                    : undefined;
                const plan = voicePlans[agent.id];
                const planRefusal = plan?.refused && plan.voiceId === voiceId ? plan.message : undefined;
                return (
                  <tr key={agent.id} className="border-t border-border">
                    <td className="px-3 py-2">
                      <Link
                        to={settingsSubTabPath(agent.id, "voice")}
                        className="underline underline-offset-2 hover:text-foreground"
                      >
                        {agent.name ?? agent.id}
                      </Link>
                    </td>
                    <td className="px-3 py-2">
                      {provider ? (
                        <span>
                          {voice.ttsVoiceName ?? voiceId ?? "Default voice"}
                          {label ? <span className="text-muted-foreground"> · {label}</span> : null}
                          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            {voiceProviderLabel(provider)}
                            <AccountKindLabel kind={voiceAccountKind(purposes, provider)} />
                          </span>
                          {planRefusal ? (
                            <span
                              role="status"
                              className="mt-1 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300"
                            >
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              {planRefusal}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">No voice set</span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <PinnedModel id={voice.ttsModel} callsWith={liveCallsSpeakWith(purposes, provider, voice.ttsModel)} />
                    </td>
                    <td className="px-3 py-2">
                      <PinnedModel id={voice.sttModel} />
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {(voice.callMode ? voice.callMode === "realtime" : voice.realtimeMode === true) ? "On" : "Off"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
