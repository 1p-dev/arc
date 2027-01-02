import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVoiceModels } from "@/gateway/voiceGatewayApi";
import { isLiveCallRefused, type VoiceConnectionStatus, type VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { useVoiceConnections } from "@/hooks/useVoiceConnections";
import { voiceProviderIds, voiceProviderLabel } from "@/lib/voice-providers";

/** The agent's own call mode is realtime: its `callMode`, else an older file's `realtimeMode` (once "Fast voice"). */
function realtimeOn(config: AgentVoiceConfig): boolean {
  return ownCallMode(config) === "realtime";
}

/** The agent's own call mode, absent when it follows the installation's; an older file's `realtimeMode` true is realtime. */
export function ownCallMode(config: AgentVoiceConfig): "chained" | "realtime" | undefined {
  if (config.callMode === "chained" || config.callMode === "realtime") return config.callMode;
  return config.realtimeMode === true ? "realtime" : undefined;
}

/** An agent's voice as `voice.config.get` answers it (mirrors runtime/src/voice/config.ts AgentVoiceConfig). */
export interface AgentVoiceConfig {
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  /** The model it reads aloud with expression on, and how steady that reading is; set by asking the agent. */
  narrationModel?: string;
  narrationStability?: number;
  /** The Fast voice switch of a voice file written before the call mode; read as `callMode: "realtime"` when true. */
  realtimeMode?: boolean;
  /** The agent's call mode (runtime voice/config.ts): realtime is Fast voice; absent, the installation's. */
  callMode?: "chained" | "realtime";
  /** Realtime with: the provider its realtime calls run on; absent, Default (the Realtime list). */
  realtimeProvider?: string;
  /** The voice on that provider's realtime model. */
  realtimeVoice?: string;
  updatedAt?: string;
}

/**
 * A provider Realtime with can name now, as `voice.config.get` with `realtimeWith` answers it (the voice resolver's
 * `realtimeWithOptions`): the realtime model a call there runs on, its voices, and the voice it speaks with by default.
 */
export type RealtimeWithOption = {
  provider: string;
  model: string;
  modelName?: string;
  voices: string[];
  defaultVoice: string;
};

/** Whether the account's plan lets the saved voice speak (`voice.config.get` with `checkPlan`). */
export type AgentVoicePlan = { refused: boolean; voiceId?: string; message?: string };

export type AgentVoice = {
  loading: boolean;
  /** The agent's stored voice could not be read, so `config` and `ownVoice` say nothing: a caller must say so instead. */
  readFailed: boolean;
  readAgain: () => void;
  /** Whether the voice services' connections are known yet; until they are, none can be called unconnected. */
  services: { known: boolean; failed: boolean; readAgain: () => void; connections: VoiceConnectionStatus[] };
  config: AgentVoiceConfig;
  voicePlan: AgentVoicePlan | undefined;
  /** False when the runtime has no voice bot to reach (`VOICE_BOT_URL` unset). */
  voiceEnabled: boolean;
  /** The provider whose voices the picker shows: the one chosen here, else the agent's own, else the first connected. */
  provider: string | undefined;
  /** The voice providers connected for voice, in the runtime's order, that a voice can be chosen on. */
  providers: string[];
  /** Shows another provider's voices; saving one of them moves the agent's voice to that provider. */
  chooseProvider: (provider: string) => void;
  /** Back to the agent's own provider's voices, when a look at another provider's was left unsaved. */
  showOwnProvider: () => void;
  providerLabel: string | undefined;
  /** That provider's connection, connected or why not (`voice.connections`). */
  connection: VoiceConnectionStatus | undefined;
  providerConnected: boolean;
  /** The connections this agent's calls run on, for the notice that names any taking no live call. */
  callConnections: VoiceConnectionStatus[];
  voices: VoiceProviderVoiceRecord[];
  voicesLoading: boolean;
  refreshVoices: () => Promise<void>;
  saving: boolean;
  /** Saves the voice (and, for an agent with none, the provider it is from); the saved config, or null on failure. */
  saveVoice: (voiceId: string) => Promise<AgentVoiceConfig | null>;
  /**
   * The agent has a voice of its own, which its calls (and its spoken replies, with a provider stored) use whatever
   * the orders on Voice › Services say: the runtime's answer (`voice.config.get` `ownVoice`, runtime/src/voice/own-voice.ts).
   */
  ownVoice: boolean;
  /**
   * "Standard voice": clears the agent's own provider, voice and model pins (`voice.config.set` `followLists`). False
   * when it was not saved.
   */
  followLists: () => Promise<boolean>;
  fastVoice: {
    on: boolean;
    saving: boolean;
    /** OpenAI's connection serves voice. */
    openAiConnected: boolean;
    /** A provider can run its calls realtime: OpenAI taking live calls, or a Realtime with option (xAI's). */
    available: boolean;
    /** OpenAI or xAI is connected, so the note says what Realtime still needs rather than to connect one. */
    realtimeProviderConnected: boolean;
    /** The agent's own call mode, absent when it follows the installation's (voice routing phase 3). */
    mode: "chained" | "realtime" | undefined;
    /** Sets the agent's own call mode; null hands it back to the installation's. */
    setMode: (mode: "chained" | "realtime" | null) => Promise<void>;
  };
  /** Realtime with: the provider and voice the agent's realtime calls run on (voice routing, 2026-11-17). */
  realtimeWith: {
    /** The saved provider, absent for Default. */
    provider: string | undefined;
    voice: string | undefined;
    /** What it can name now; empty until read, or when nothing can serve. */
    options: RealtimeWithOption[];
    saving: boolean;
    /** Saves a provider and voice; null is Default, which hands the choice back to the Realtime list. */
    choose: (choice: { provider: string; voice: string } | null) => Promise<void>;
  };
};

/**
 * One agent's voice, read and written through `voice.config.get` and `voice.config.set` (the agent's
 * `voice-config.json`), with its provider's voices (`voice.provider.listVoices` through `useVoiceConnections`). The one
 * source for every place that shows or changes it (`useAgentVoiceNow`): the Voice page, the agent's own page and Chat
 * settings. What is read, what is saved and what a save says are here once.
 *
 * The voices are the agent's own voice provider's. An agent with none set gets the first voice provider (in the
 * runtime's order, voice.models) with a connection that can serve voice, and a saved voice then sets that provider
 * too. Another connected provider's voices can be shown (`chooseProvider`); saving one moves the agent's voice there,
 * and `voice.config.set` drops the models stored for the provider it leaves.
 */
export function useAgentVoice(agentId: string): AgentVoice {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const { api, connections, connected, error: connectionsError, refresh: refreshConnections } = useVoiceConnections();
  // The runtime answers for every voice provider, connected or not, so an empty list is one that was not read.
  const servicesKnown = connections.length > 0;

  const [loading, setLoading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<AgentVoiceConfig>({});
  const [ownVoice, setOwnVoice] = useState(false);
  const [voicePlan, setVoicePlan] = useState<AgentVoicePlan | undefined>();
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [voices, setVoices] = useState<VoiceProviderVoiceRecord[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [fastVoiceSaving, setFastVoiceSaving] = useState(false);
  const [realtimeOptions, setRealtimeOptions] = useState<RealtimeWithOption[]>([]);
  const [realtimeSaving, setRealtimeSaving] = useState(false);

  const voiceModels = useVoiceModels();
  const agentProvider = config.ttsProvider?.trim().toLowerCase() || undefined;
  const [chosenProvider, setChosenProvider] = useState<string | undefined>();
  const providers = useMemo(
    () => voiceProviderIds(voiceModels, ...connected).filter((id) => connected.includes(id)),
    [connected, voiceModels],
  );
  const provider = useMemo(() => {
    if (chosenProvider && providers.includes(chosenProvider)) return chosenProvider;
    if (agentProvider) return agentProvider;
    return providers[0];
  }, [agentProvider, chosenProvider, providers]);
  const connection = useMemo(
    () => (provider ? connections.find((entry) => entry.provider === provider) : undefined),
    [connections, provider],
  );
  const providerConnected = connection?.connected === true;

  // A realtime call runs on OpenAI's realtime model or, where the voice-bot runs it, xAI's (Realtime with's options).
  // OpenAI's needs its connection able to serve voice and to take live calls: one with an endpoint of its own takes none.
  const openAiConnected = connected.includes("openai");
  const openAiLiveCalls = openAiConnected && !connections.some((entry) => entry.provider === "openai" && isLiveCallRefused(entry));
  // The provider it speaks with, the one it listens with, and while its calls are realtime the provider its Realtime
  // with names (OpenAI for Default, the Realtime list's lead).
  const callConnections = useMemo(() => {
    const listen = config.sttProvider?.trim().toLowerCase() || undefined;
    const realtime = realtimeOn(config) ? config.realtimeProvider?.trim().toLowerCase() || "openai" : undefined;
    const ids = new Set([provider, listen, realtime].filter(Boolean));
    return connections.filter((entry) => ids.has(entry.provider));
  }, [connections, provider, config, config.sttProvider]);

  // The agent's voice changed elsewhere (another tab, Chat settings, an agent's voice tool call): read it again, so
  // the page never shows a voice the runtime no longer uses (`voice.config.changed`, the agent id only).
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      gw.on("voice.config.changed", (payload) => {
        if ((payload as { agentId?: string } | undefined)?.agentId === agentId) setChanges((count) => count + 1);
      }),
    [gw, agentId],
  );
  // The agent the shown voice was read for: a read again for it keeps what is shown until the answer comes.
  const readFor = useRef<string | undefined>(undefined);

  useEffect(() => {
    // Asked again on every reconnect, so a read lost with the connection is not the last word.
    if (status !== "connected") return;
    let cancelled = false;
    const failed = () => {
      readFor.current = undefined;
      setReadFailed(true);
      setLoading(false);
    };
    if (readFor.current !== agentId) setLoading(true);
    gw.request("voice.config.get", { agentId, checkPlan: true, realtimeWith: true })
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.payload) {
          const payload = res.payload as {
            config: AgentVoiceConfig;
            ownVoice?: boolean;
            voiceEnabled?: boolean;
            voicePlan?: AgentVoicePlan;
            realtimeWith?: RealtimeWithOption[];
          };
          setConfig(payload.config ?? {});
          setRealtimeOptions(Array.isArray(payload.realtimeWith) ? payload.realtimeWith : []);
          setOwnVoice(payload.ownVoice === true);
          setVoicePlan(payload.voicePlan);
          setVoiceEnabled(payload.voiceEnabled !== false);
          readFor.current = agentId;
          setReadFailed(false);
          setLoading(false);
        } else {
          failed();
        }
      })
      .catch(() => {
        if (!cancelled) failed();
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, gw, changes, status]);

  // The provider the shown list belongs to: a read for another provider that answers late is dropped, and the list
  // empties while the next provider's voices load, so no voice is ever chosen under the wrong provider.
  const listFor = useRef<string | undefined>(undefined);
  const refreshVoices = useCallback(async () => {
    listFor.current = provider;
    if (!provider || !providerConnected) {
      setVoices([]);
      return;
    }
    setVoicesLoading(true);
    try {
      const listed = await api.listProviderVoices({ provider });
      if (listFor.current === provider) setVoices(listed);
    } catch {
      if (listFor.current === provider) setVoices([]);
    } finally {
      if (listFor.current === provider) setVoicesLoading(false);
    }
  }, [api, provider, providerConnected]);

  const chooseProvider = useCallback(
    (next: string) => {
      if (next === provider) return;
      setVoices([]);
      setChosenProvider(next);
    },
    [provider],
  );

  const showOwnProvider = useCallback(() => setChosenProvider(undefined), []);

  useEffect(() => {
    void refreshVoices();
  }, [refreshVoices]);

  const saveVoice = useCallback(
    async (voiceId: string): Promise<AgentVoiceConfig | null> => {
      // A voice is saved only from the list it was chosen in, which is the shown provider's.
      if (voiceId && !voices.some((entry) => entry.voiceId === voiceId)) {
        toast.error("Choose a voice from the list shown, then save.");
        return null;
      }
      setSaving(true);
      try {
        const voiceName = voices.find((entry) => entry.voiceId === voiceId)?.name;
        // A voice belongs to its provider: saving one stores the provider these voices are from, and an agent whose
        // calls listen on a provider of their own moves its listening with it. The runtime drops the models stored for
        // the provider it leaves (`voice.config.set`).
        const moves = Boolean(provider && voiceId && provider !== agentProvider);
        const patch: Partial<AgentVoiceConfig> = {
          ...(moves ? { ttsProvider: provider } : {}),
          ...(moves && config.sttProvider?.trim() ? { sttProvider: provider } : {}),
          ttsVoiceId: voiceId || undefined,
          ttsVoiceName: voiceName || undefined,
        };
        const res = await gw.request("voice.config.set", { agentId, config: patch });
        if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
        const saved = res.payload as { config: AgentVoiceConfig; ownVoice?: boolean };
        const updated = saved.config ?? {};
        setConfig(updated);
        setOwnVoice(saved.ownVoice === true);
        setChosenProvider(undefined);
        toast.success(`Voice updated${voiceName ? ` to ${voiceName}` : ""}`);
        return updated;
      } catch (err) {
        toast.error(`Failed to save voice: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      } finally {
        setSaving(false);
      }
    },
    [agentId, agentProvider, config.sttProvider, gw, provider, voices],
  );

  const followLists = useCallback(async (): Promise<boolean> => {
    setSaving(true);
    try {
      const res = await gw.request("voice.config.set", { agentId, followLists: true });
      if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
      const saved = res.payload as { config: AgentVoiceConfig; ownVoice?: boolean };
      setConfig(saved.config ?? {});
      setOwnVoice(saved.ownVoice === true);
      setChosenProvider(undefined);
      toast.success("This agent now uses the standard voice");
      return true;
    } catch (err) {
      toast.error(`Failed to change the voice: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setSaving(false);
    }
  }, [agentId, gw]);

  const setCallMode = useCallback(
    async (mode: "chained" | "realtime" | null) => {
      setFastVoiceSaving(true);
      try {
        // The agent's own call mode (voice routing phase 3); null clears it, so the installation's decides (chained
        // unless the operator set it on Voice › Services).
        const res = await gw.request("voice.config.set", { agentId, config: { callMode: mode } });
        if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
        setConfig((res.payload as { config: AgentVoiceConfig }).config ?? {});
        toast.success(
          mode === "realtime"
            ? "Calls with this agent are now fast calls"
            : mode === "chained"
              ? "Calls with this agent are now standard calls"
              : "Calls with this agent are now the same as other agents'",
        );
      } catch (err) {
        toast.error(`Failed to change the kind of call: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setFastVoiceSaving(false);
      }
    },
    [agentId, gw],
  );

  const chooseRealtimeWith = useCallback(
    async (choice: { provider: string; voice: string } | null) => {
      setRealtimeSaving(true);
      try {
        // The agent's own realtime provider and voice, which the runtime's voice resolver reads when a call starts;
        // null is Default, which removes both.
        const patch = choice
          ? { realtimeProvider: choice.provider, realtimeVoice: choice.voice }
          : { realtimeProvider: null, realtimeVoice: null };
        const res = await gw.request("voice.config.set", { agentId, config: patch });
        if (!res.ok) throw new Error((res.error as { message?: string })?.message ?? "Failed to save");
        setConfig((res.payload as { config: AgentVoiceConfig }).config ?? {});
        toast.success(
          choice
            ? `Fast calls with this agent speak as ${realtimeVoiceName(choice.voice)} on ${voiceProviderLabel(choice.provider)}`
            : "Fast calls with this agent use the default voice",
        );
      } catch (err) {
        toast.error(`Failed to change the voice on fast calls: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setRealtimeSaving(false);
      }
    },
    [agentId, gw],
  );

  return {
    loading,
    readFailed,
    readAgain: () => setChanges((count) => count + 1),
    services: {
      known: servicesKnown,
      failed: !servicesKnown && Boolean(connectionsError),
      readAgain: () => void refreshConnections(),
      connections,
    },
    config,
    voicePlan,
    voiceEnabled,
    provider,
    providers,
    chooseProvider,
    showOwnProvider,
    providerLabel: provider ? voiceProviderLabel(provider) : undefined,
    connection,
    providerConnected,
    callConnections,
    voices,
    voicesLoading,
    refreshVoices,
    saving,
    saveVoice,
    ownVoice,
    followLists,
    fastVoice: {
      on: realtimeOn(config),
      saving: fastVoiceSaving,
      openAiConnected,
      // Any provider a realtime call can run on: OpenAI's live calls, or a Realtime with option the runtime offers
      // (xAI's, where the voice-bot runs it).
      available: openAiLiveCalls || realtimeOptions.length > 0,
      realtimeProviderConnected: openAiConnected || connected.includes("xai"),
      mode: ownCallMode(config),
      setMode: setCallMode,
    },
    realtimeWith: {
      provider: config.realtimeProvider?.trim().toLowerCase() || undefined,
      voice: config.realtimeVoice?.trim().toLowerCase() || undefined,
      options: realtimeOptions,
      saving: realtimeSaving,
      choose: chooseRealtimeWith,
    },
  };
}

/** A realtime voice's name: its id with a capital, as the runtime names built-in voices (provider-voices.ts). */
export function realtimeVoiceName(voice: string): string {
  return voice ? voice[0].toUpperCase() + voice.slice(1) : voice;
}
