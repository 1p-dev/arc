/**
 * `voice_setup`: an agent's live-call and spoken-reply voice. It lists a
 * provider's voices, sets an agent's voice and models, and reads an ElevenLabs
 * voice or account, all on the provider's connection (voice/connection.ts).
 * It keeps no key of its own: a provider is connected once, on the Providers
 * page or with the `providers` tool (plan one-provider-connection, phase 6).
 */

import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import {
  isNarrationModelAlias,
  REALTIME_PROVIDER_CAPABILITY,
  realtimeVoicesFor,
} from "../canon/voice-speech-models.js";
import { loadConfig } from "../config/config.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { type AgentVoiceConfig, getAgentVoiceConfig, setAgentVoiceConfig } from "./config.js";
import {
  connectedVoiceProviders,
  resolveVoiceConnection,
  VoiceConnectionError,
  voiceConnectionStatus,
  voiceConnectionStatuses,
} from "./connection.js";
import { readElevenLabsAccount, readElevenLabsVoice } from "./elevenlabs-api.js";
import { VOICE_NOT_IN_POOL_CODE, voiceNotInPoolMessage } from "./not-in-pool-refusal.js";
import { followVoiceLists, hasOwnSpeakingVoice, staleOnProviderChange } from "./own-voice.js";
import { listProviderVoices } from "./provider-voices.js";
import { inferredOwnSpeechProvider } from "./resolver/call.js";
import { realtimeWithOptions } from "./resolver/realtime.js";
import { voiceBotSupports } from "./tunnel-slot.js";
import { liveCallSpeechModel } from "./voice-models.js";

type VoiceProviderDefaults = {
  ttsVoiceId?: string;
  ttsVoiceName?: string;
};

/**
 * What set_voice stores when the call leaves a voice out. It stores no model
 * the call does not name: an agent with none follows the installation's voice
 * models (Admin > Voice), then the model catalogue's defaults, read at each call.
 */
function providerDefaults(provider: string): VoiceProviderDefaults | undefined {
  switch (provider) {
    case "elevenlabs":
      return {};
    case "openai":
      return { ttsVoiceId: "alloy", ttsVoiceName: "Alloy" };
    default:
      return undefined;
  }
}

/** What get_config and follow_lists say about where the agent's voice comes from. */
function voiceSource(ownVoice: boolean): string {
  return ownVoice
    ? "This agent has a voice of its own: its calls, and its spoken replies when a speech provider is stored, use it whatever the lists on Admin > Voice > Services say. follow_lists clears it so the lists decide."
    : "This agent follows the voice lists: spoken replies and audio_say speak on the first provider of Speech that can serve; a chained call speaks on the first row of Speech that can serve a call and listens on the first of Listening on calls; a realtime call runs on the first row of Realtime that can serve, unless its Realtime with names a provider (Admin > Voice > Services). set_voice gives it a voice of its own.";
}

/** What set_voice's result says about the models it did not store. */
const MODELS_FOLLOW_DEFAULTS =
  "Models this call did not name are not stored: the agent follows the installation's voice defaults (Admin > Voice > Services), then the model catalogue's.";

const VoiceSetupInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["list_voices", "set_voice", "follow_lists", "get_config", "get_voice", "get_account"],
      description:
        "list_voices | set_voice (gives the agent a voice of its own) | follow_lists (clears the agent's own provider, voice and model pins, so the lists on Admin > Voice > Services decide; speed, language and the call mode stay) | get_config (the agent's voice, whether it has its own or follows the lists, and which voice providers are connected) | get_voice (ElevenLabs: the models and accents a voice is verified on, and its stored settings) | get_account (ElevenLabs: plan and characters left)",
    },
    provider: { type: "string", enum: ["elevenlabs", "openai"] },
    agentId: {
      type: "string",
      description: "Agent ID. Required for set_voice and follow_lists. Defaults to main for get_config.",
    },
    ttsVoiceId: {
      type: "string",
      description: "The voice to set (set_voice) or inspect (get_voice; default: the agent's voice).",
    },
    ttsVoiceName: { type: "string" },
    ttsModel: {
      type: "string",
      description:
        "The speech model this agent speaks with (set_voice). Leave it out to follow the installation's voice defaults (Admin > Voice > Services), then the model catalogue's. A model live calls cannot stream is stored, and the result's liveCalls says what calls speak with instead.",
    },
    ttsInstructions: { type: "string" },
    ttsSpeed: { type: "number", description: "TTS speed (0.7-1.2). set_voice only." },
    narrationModel: {
      type: "string",
      description:
        "Model id audio_say renders with for model \"narration\", on the agent's own provider. set_voice only; no provider needed. Unset: the provider's expressive narration model.",
    },
    narrationStability: {
      type: "number",
      description:
        'ElevenLabs stability (0 to 1) audio_say sends for model "narration" when the call sets none. set_voice only. Unset: the voice\'s own setting.',
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

/**
 * A provider whose connection cannot serve voice: the seam's reason as the code's detail, and the sentence. A chat
 * whose pool holds none of the provider's accounts is `provider_not_in_pool`, naming only the chat's own pool (the
 * seam's `poolName`, set for the turn's own person only), never "not connected".
 */
function notConnected(error: VoiceConnectionError) {
  const notInPool = error.reason === "not-in-pool";
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: notInPool ? VOICE_NOT_IN_POOL_CODE : "provider_not_connected",
          provider: error.provider,
          reason: error.reason,
          ...(notInPool && error.poolName ? { pool: error.poolName } : {}),
          message: notInPool ? voiceNotInPoolMessage(error.poolName) : error.message,
        }),
      },
    ],
  };
}

/** Who is asking, from the tool's registration: its session key, else the agent it was registered for. */
export type VoiceCaller = { sessionKey?: string; agentId?: string };

/**
 * Who may change an agent's voice: the agent itself, or the main agent for any agent (voice-routing plan, section
 * 04). The caller is its session's agent, else the agent the tool was registered for; a registration that names
 * neither is refused, as the models tool refuses a caller it cannot read. With no registration at all (an internal
 * caller), the change is not the agent's to refuse.
 */
export function refuseOtherAgentsVoice(caller: VoiceCaller | undefined, agentId: string) {
  if (!caller) {
    return undefined;
  }
  const cfg = loadConfig();
  const key = caller.sessionKey?.trim();
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
    config: cfg,
    ...(key ? { sessionKey: key } : {}),
  });
  const callerAgent = key ? sessionAgentId : caller.agentId?.trim() ? normalizeAgentId(caller.agentId) : undefined;
  if (callerAgent && (callerAgent === normalizeAgentId(agentId) || callerAgent === defaultAgentId)) {
    return undefined;
  }
  return fail(
    "not_your_voice",
    `Only ${agentId} itself or the main agent changes ${agentId}'s voice. Ask the operator, or the main agent, to change it.`,
  );
}

/**
 * The six `voice_setup` actions, which the `voice` tool runs too (`voices`, `set_voice`, `clear_voice`, `account`), so
 * the old name keeps the same code and the same results (voice-routing plan, section 04).
 */
export async function runVoiceSetupAction(action: string, params: Record<string, unknown>, caller?: VoiceCaller) {
  try {
    switch (action) {
      case "list_voices": {
        const provider = (params.provider as string) || "elevenlabs";
        const voices = await listProviderVoices({ provider });
        // What the provider states about a voice (gender, accent,
        // description, use case) rides along where it states it, so a
        // voice can be chosen by more than its name.
        return ok({
          voices: voices.map((v) => ({
            id: v.voiceId,
            name: v.name,
            category: v.category,
            ...(v.gender ? { gender: v.gender } : {}),
            ...(v.accent ? { accent: v.accent } : {}),
            ...(v.description ? { description: v.description } : {}),
            ...(v.useCase ? { useCase: v.useCase } : {}),
          })),
        });
      }

      case "set_voice": {
        const agentId = params.agentId as string;
        if (!agentId) {
          return fail("missing_params", "agentId is required for set_voice");
        }
        const notYours = refuseOtherAgentsVoice(caller, agentId);
        if (notYours) {
          return notYours;
        }
        const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
        const changesVoice = Boolean(params.ttsVoiceId || params.ttsVoiceName || params.ttsModel);
        if (changesVoice && !provider) {
          return fail(
            "missing_params",
            "provider is required when setting a voice or TTS model. Use 'elevenlabs' or 'openai'.",
          );
        }
        const defaults = provider ? providerDefaults(provider) : undefined;
        if (provider && !defaults) {
          return fail("invalid_provider", "provider must be 'elevenlabs' or 'openai'");
        }
        const connection = provider ? voiceConnectionStatus(provider) : undefined;
        if (connection && !connection.connected) {
          return notConnected(
            new VoiceConnectionError(connection.provider, connection.reason, undefined, undefined, connection.poolName),
          );
        }
        // Stored as given, like ttsModel: the provider refuses an id it does
        // not know when audio_say renders. Only the alias itself is refused,
        // because a stored "narration" would name no model at all.
        const narrationModel = typeof params.narrationModel === "string" ? params.narrationModel.trim() : "";
        if (isNarrationModelAlias(narrationModel)) {
          return fail("invalid_model", "narrationModel must be a model id, not the alias itself.");
        }
        const narrationStability = params.narrationStability;
        if (
          narrationStability !== undefined &&
          narrationStability !== null &&
          (typeof narrationStability !== "number" ||
            !Number.isFinite(narrationStability) ||
            narrationStability < 0 ||
            narrationStability > 1)
        ) {
          return fail("invalid_voice_settings", "narrationStability must be a number from 0 to 1.");
        }
        const rawVoiceId = typeof params.ttsVoiceId === "string" ? params.ttsVoiceId.trim() : "";
        // OpenAI's built-in IDs are lowercase names. ElevenLabs IDs are
        // opaque and case-sensitive, so never normalise those values.
        const voiceId = provider === "openai" ? rawVoiceId.toLowerCase() : rawVoiceId;
        // A provider with built-in voices (OpenAI's live calls run on its
        // realtime model) takes only the voices that model lists.
        const builtInVoices = provider ? realtimeVoicesFor(provider) : undefined;
        if (voiceId && builtInVoices && !builtInVoices.includes(voiceId)) {
          return fail(
            "invalid_voice",
            `Unknown OpenAI voice '${voiceId}'. Run list_voices for openai and choose one of the returned IDs.`,
          );
        }
        if (provider === "elevenlabs" && !voiceId) {
          return fail(
            "missing_params",
            "ttsVoiceId is required for ElevenLabs. Run list_voices and choose one of the returned IDs.",
          );
        }
        const ttsModel = typeof params.ttsModel === "string" ? params.ttsModel.trim() : "";
        // The agent's call mode (voice routing phase 3): realtime runs its calls on the Realtime list, chained listens,
        // thinks and speaks apart; it takes the place of the older Fast voice switch.
        const callMode = params.callMode === "realtime" || params.callMode === "chained" ? params.callMode : undefined;
        if (params.callMode !== undefined && !callMode) {
          return fail("invalid_params", "callMode is realtime or chained.");
        }
        // Realtime with: the provider the agent's realtime calls run on, and its voice there (resolver/realtime.ts).
        const realtimeProvider =
          typeof params.realtimeProvider === "string" ? params.realtimeProvider.trim().toLowerCase() : "";
        if (realtimeProvider && !Object.hasOwn(REALTIME_PROVIDER_CAPABILITY, realtimeProvider)) {
          return fail(
            "invalid_params",
            `realtimeProvider is one of ${Object.keys(REALTIME_PROVIDER_CAPABILITY).join(", ")}.`,
          );
        }
        const realtimeVoice = typeof params.realtimeVoice === "string" ? params.realtimeVoice.trim().toLowerCase() : "";
        const stored = provider || callMode || realtimeProvider || realtimeVoice ? getAgentVoiceConfig(agentId) : null;
        if (realtimeVoice) {
          const on = realtimeProvider || stored?.realtimeProvider?.trim().toLowerCase();
          if (!on) {
            return fail("missing_params", "realtimeVoice is a voice of realtimeProvider's: name the provider too.");
          }
          if (!(realtimeVoicesFor(on) ?? []).includes(realtimeVoice)) {
            return fail(
              "invalid_voice",
              `Unknown ${on} realtime voice '${realtimeVoice}'. Run voices with provider ${on} and choose one of the returned IDs.`,
            );
          }
        }
        const patch: Partial<AgentVoiceConfig> = {
          ...(callMode ? { callMode } : {}),
          ...(realtimeProvider ? { realtimeProvider } : {}),
          ...(realtimeVoice ? { realtimeVoice } : {}),
          sttProvider: provider || undefined,
          ttsProvider: provider || undefined,
          ttsVoiceId: voiceId || defaults?.ttsVoiceId,
          // The default voice's name goes with the default voice only: a voice the call names keeps its own name or none.
          ttsVoiceName: (params.ttsVoiceName as string | undefined) || (voiceId ? undefined : defaults?.ttsVoiceName),
          ttsModel: ttsModel || undefined,
          ttsInstructions: params.ttsInstructions as string | undefined,
          ttsSpeed: params.ttsSpeed != null ? Number(params.ttsSpeed) : undefined,
          narrationModel: narrationModel || undefined,
          narrationStability: typeof narrationStability === "number" ? narrationStability : undefined,
        };
        // A model, voice or name stored for another provider cannot run on this one, so a provider change drops it
        // unless the call names a new one, the provider a stored voice names none for included.
        const remove = [
          ...(provider || realtimeProvider
            ? staleOnProviderChange(
                stored,
                patch,
                inferredOwnSpeechProvider(stored, () => connectedVoiceProviders()),
              )
            : []),
          // A file written with the older Fast voice switch keeps one of the two.
          ...(callMode && stored?.realtimeMode !== undefined ? (["realtimeMode"] as const) : []),
        ];
        const config =
          remove.length > 0
            ? setAgentVoiceConfig(agentId, patch, undefined, { remove })
            : setAgentVoiceConfig(agentId, patch);
        // A model a live call cannot speak with is stored all the same
        // (audio_say and channel replies use it); the result says what
        // live calls speak with instead, for the voice-bot connected now.
        const live =
          ttsModel && provider ? liveCallSpeechModel(loadConfig(), provider, ttsModel, voiceBotSupports) : undefined;
        // A Realtime with that cannot serve now is stored all the same; the result says its calls run as Default.
        const realtimeWith =
          realtimeProvider &&
          !realtimeWithOptions(loadConfig(), null, connectedVoiceProviders(), voiceBotSupports).some(
            (option) => option.provider === realtimeProvider,
          )
            ? `${realtimeProvider} has no Realtime row that can serve now, so this agent's realtime calls run as Default until it has; voice(action=explain, function=call) says why.`
            : undefined;
        return ok({
          agentId,
          config,
          models: MODELS_FOLLOW_DEFAULTS,
          ...(realtimeWith ? { realtimeWith } : {}),
          ...(live?.unfit
            ? {
                liveCalls: live.model
                  ? `${live.unfit} is not served on a socket the voice-bot streams live calls over, so this agent's live calls speak with ${live.model}. audio_say and channel replies use ${live.unfit}.`
                  : `${live.unfit} is not served on a socket the voice-bot streams live calls over, and no other ${provider} speech model is, so this agent cannot take live calls on ${provider}.`,
              }
            : {}),
        });
      }

      case "follow_lists": {
        const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
        if (!agentId) {
          return fail("missing_params", "agentId is required for follow_lists");
        }
        const notYours = refuseOtherAgentsVoice(caller, agentId);
        if (notYours) {
          return notYours;
        }
        const config = followVoiceLists(agentId);
        return ok({ agentId, config, ownVoice: false, voiceSource: voiceSource(false) });
      }

      case "get_config": {
        const agentId = (params.agentId as string) || "main";
        const config = getAgentVoiceConfig(agentId);
        const ownVoice = hasOwnSpeakingVoice(config);
        return ok({
          agentId,
          config: config || {},
          ownVoice,
          voiceSource: voiceSource(ownVoice),
          // Each voice provider's connection: connected, or the seam's reason and where to fix it.
          providers: voiceConnectionStatuses(),
        });
      }

      case "get_voice":
      case "get_account": {
        const agentId = (params.agentId as string) || "main";
        const stored = getAgentVoiceConfig(agentId);
        const provider =
          (typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "") ||
          stored?.ttsProvider ||
          "elevenlabs";
        if (provider !== "elevenlabs") {
          return fail("unsupported_provider", `${action} reads from ElevenLabs only.`);
        }
        const { apiKey, baseUrl } = await resolveVoiceConnection("elevenlabs");
        if (action === "get_account") {
          const read = await readElevenLabsAccount({ apiKey, baseUrl });
          return read.ok ? ok({ provider, account: read.account }) : fail(read.reason, read.message);
        }
        const voiceId =
          (typeof params.ttsVoiceId === "string" && params.ttsVoiceId.trim()) ||
          (stored?.ttsProvider === "elevenlabs" ? stored.ttsVoiceId : undefined);
        if (!voiceId) {
          return fail("missing_params", "ttsVoiceId is required: this agent has no ElevenLabs voice set.");
        }
        return ok({
          provider,
          voice: await readElevenLabsVoice({ apiKey, baseUrl, voiceId }),
        });
      }

      default:
        return fail("unknown_action", `Unknown: ${action}`);
    }
  } catch (error) {
    if (error instanceof VoiceConnectionError) {
      return notConnected(error);
    }
    return fail("error", error instanceof Error ? error.message : String(error));
  }
}

/** `voice_setup`, the old name of the `voice` tool's agent actions, kept for skills and flows that name it. */
export function createVoiceSetupTool(ctx?: VoiceCaller) {
  return {
    name: "voice_setup",
    label: "Voice Setup",
    description:
      "The older name of the voice tool's agent actions, kept so skills and flows that name it keep working: prefer the voice tool. Lists a voice provider's voices, inspects a voice or the ElevenLabs account, and sets per-agent voice defaults, including the narration model audio_say uses for expressive delivery. An agent either has a voice of its own (set_voice), which its calls and spoken replies use whatever the lists on Admin > Voice > Services say, or follows those lists (follow_lists). An agent changes its own voice; the main agent any agent's. Voice runs on the provider's connection: connect OpenAI or ElevenLabs on the Accounts page (or with the providers tool); this tool takes no key.",
    parameters: VoiceSetupInput,
    async execute(_id: string, params: Record<string, unknown>) {
      return runVoiceSetupAction(params.action as string, params, ctx);
    },
  };
}
