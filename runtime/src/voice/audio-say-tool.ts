/**
 * Tool: audio_say
 *
 * Render text to speech and save it as an MP3 in a workspace: a spoken reply,
 * a pronunciation, or a narration or voiceover file. The result includes audio
 * metadata consumed automatically by the web UI, which shows the call's `text`
 * in a voice quote under the player (#78); the agent's reply text is only what
 * it adds, and it never predicts a media tag before the tool has finished.
 *
 * Provider selection: an explicit provider arg (it must be connected) > the
 * provider of the agent's own voice (voice-config ttsProvider, which must be
 * able to speak, or the clip is not made: a voice is never moved to another
 * provider's) > the one Spoken replies list (tts/speech-kind.ts), the next row
 * serving when one cannot, with a `notice` in the result saying so. The key
 * and endpoint are the provider's connection's, through the provider access
 * seam (voice/connection.ts), and nothing else.
 * Voice selection mirrors voice calls: explicit voiceId > agent voice-config
 * ttsVoiceId > provider's house voice.
 * Model selection: explicit model id > `model: "narration"` (agent
 * narrationModel, else the provider's narration default) > agent ttsModel >
 * the provider's reply default. The defaults are the installation's voice
 * models for the provider, else the model catalogue's (`defaultVoiceModelFor`,
 * voice-models.ts), read when a render asks; a model is sent as the
 * catalogue's current id for it, so a stored superseded id renders on its
 * successor. Stored voice, model and narration
 * settings count only when the agent's ttsProvider is the provider chosen.
 * ElevenLabs voice settings go only where something sets them: the call's
 * own, and on the narration route the agent's narrationStability when the call
 * sets no stability. Anything unset keeps the voice's stored setting, and the
 * result echoes exactly what was sent so an approved read can be repeated.
 *
 * With no voice provider connected the tool returns a structured error with the
 * seam's reason, which the agent turns into "connect OpenAI or ElevenLabs on
 * the Accounts page".
 */

import * as path from "node:path";
import { turnedOffRefusal } from "../agents/routing/kind-resolver.js";
import { isTurnedOffForKind } from "../agents/routing/kind-sources.js";
import {
  ELEVENLABS_STABILITY_PRESETS,
  HOUSE_SPEECH_VOICES,
  isNarrationModelAlias,
  speechVoiceSettingsToSend,
} from "../canon/voice-speech-models.js";
import { curatedKindDispatchId } from "../catalog/curated-models.js";
import { loadConfig } from "../config/config.js";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { WorkspaceRef } from "../orchestration/types.js";
import { speechFallbackNotice, type SpeechAttemptFailure } from "../tts/speech-kind.js";
import { readSpeechOrder } from "../tts/tts.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../workspaces/access.js";
import { writeWorkspaceFileFromBuffer } from "../workspaces/files.js";
import { ensureDefaultWorkspace, getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import { workspaceFileUrl, workspaceMarkdownLink } from "../workspaces/media-reference-grammar.js";
import { revalidateWorkspaceCommit } from "../workspaces/tools/shared.js";
import { AUDIO_SAY_TOOL_NAME } from "./audio-say-spoken.js";
import { getAgentVoiceConfig } from "./config.js";
import {
  connectedVoiceProviders,
  resolveVoiceConnection,
  VoiceConnectionError,
  voiceConnectionStatus,
} from "./connection.js";
import { classifyElevenLabsFailure, type ElevenLabsFailure, readElevenLabsFailure } from "./elevenlabs-api.js";
import { rowUse } from "../agents/providers/provider-access.js";
import { defaultVoiceModelFor } from "./voice-models.js";

const log = createSubsystemLogger("voice");

type SupportedProvider = "elevenlabs" | "openai";
const SUPPORTED: SupportedProvider[] = ["elevenlabs", "openai"];

/**
 * One call's ceiling. It sits under every model this tool reaches: the
 * tightest take 4,096 characters (OpenAI's speech endpoint) and 5,000
 * (ElevenLabs' most expressive model). There is no chunking: a longer script is
 * several calls.
 */
const MAX_TEXT_CHARS = 4000;

/**
 * How long one render may take. A spoken reply is short and latency is the
 * point, so it gives up at 30 s. A narration render (the narration route, or
 * any render on the provider's narration model where that is not its reply
 * model, which is how an approved take is repeated) can be a long script on a
 * slower model, so it gets 120 s (operator ruling, #802).
 */
const REPLY_TIMEOUT_MS = 30_000;
const NARRATION_TIMEOUT_MS = 120_000;

/** The ElevenLabs voice settings a call may set, with the ranges ElevenLabs documents. */
const VOICE_SETTING_RANGES = {
  stability: { min: 0, max: 1 },
  similarityBoost: { min: 0, max: 1 },
  style: { min: 0, max: 1 },
  speed: { min: 0.7, max: 1.2 },
} as const;

type VoiceSettingName = keyof typeof VOICE_SETTING_RANGES;
type VoiceSettings = Partial<Record<VoiceSettingName, number>>;

/** Each setting's name on the ElevenLabs wire. */
const WIRE_NAMES: Record<VoiceSettingName, string> = {
  stability: "stability",
  similarityBoost: "similarity_boost",
  style: "style",
  speed: "speed",
};

const PRESETS_TEXT = Object.entries(ELEVENLABS_STABILITY_PRESETS)
  .map(([name, value]) => `${value} ${name}`)
  .join(", ");

const AudioSayInput = {
  type: "object",
  required: ["text"],
  properties: {
    text: {
      type: "string",
      description: `What to speak, up to ${MAX_TEXT_CHARS} characters: a reply, a pronunciation, or a narration or voiceover script. Render a longer script in sections, one call each.`,
    },
    voiceId: {
      type: "string",
      description:
        "Optional voice override. Falls back to the agent's voice-config ttsVoiceId, then to the provider's house default.",
    },
    provider: {
      type: "string",
      enum: ["elevenlabs", "openai"],
      description:
        "Optional provider override; it must be connected, and it is never swapped for another. Default: the agent's own voice-config ttsProvider (never moved to another provider), else the first provider of the Spoken replies list (Voice Models) that can serve.",
    },
    model: {
      type: "string",
      description: `Optional. A model id, or "narration" for the agent's narration model (voice_setup narrationModel, else the installation's narration model, else the provider's expressive narration model). Default: the agent's ttsModel from voice setup, else the installation's speech model (Admin > Voice Models), else the provider's fast reply model. The result names the model used.`,
    },
    stability: {
      type: "number",
      description: `ElevenLabs only, 0 to 1; lower is more expressive and less stable. The narration model's presets: ${PRESETS_TEXT}. Default: on the narration route the agent's narrationStability, otherwise the voice's own setting.`,
    },
    similarityBoost: {
      type: "number",
      description: "ElevenLabs only, 0 to 1. How closely to hold the original voice. Default: the voice's own setting.",
    },
    style: {
      type: "number",
      description:
        "ElevenLabs only, 0 to 1. Style exaggeration; above 0 adds latency. Default: the voice's own setting.",
    },
    speed: {
      type: "number",
      description: "ElevenLabs only, 0.7 to 1.2. Default: the voice's own setting.",
    },
    workspaceId: {
      type: "string",
      description: "Optional workspace to save into. Default: the agent's own workspace, else the default workspace.",
    },
    filename: {
      type: "string",
      description:
        "Optional name for the clip, without extension or folder: it is saved as audio/<filename>.mp3. Default: derived from text + timestamp.",
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string, extra?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: code, message, ...extra }) }] };
}

function slugify(text: string, maxLen = 40): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || "audio"
  );
}

/**
 * The clip's name from the call's `filename`, empty for the default, or the
 * reason it cannot be one. Checked before anything is billed.
 *
 * A NAME, not a path: the parameter is "filename (without extension)" and the
 * clip always lands in `audio/`, which is what keeps clips browsable. It used
 * to be joined unchecked, so `../engram/inbox/x` wrote `engram/inbox/x.mp3`
 * for any agent, past every guard the workspace file tools ask. A separator of
 * either kind and a name that is only dots are refused, which leaves
 * `audio/<name>.mp3` as the only file a call can name.
 */
function readClipName(params: Record<string, unknown>): { name: string } | { error: string } {
  const raw = typeof params.filename === "string" ? params.filename.trim() : "";
  const name = raw.replace(/\.mp3$/i, "");
  if (/[/\\]/.test(name) || /^\.+$/.test(name)) {
    return {
      error: `filename names the clip, not a path: '${raw}' is not a name. The clip is saved as audio/<filename>.mp3; pass a name with no '/' or '\\', such as 'greeting'.`,
    };
  }
  return { name };
}

/** The call's own voice settings, or the reason they cannot be sent. Checked before anything is billed. */
function readVoiceSettings(params: Record<string, unknown>): { settings: VoiceSettings } | { error: string } {
  const settings: VoiceSettings = {};
  for (const [key, range] of Object.entries(VOICE_SETTING_RANGES) as Array<
    [VoiceSettingName, { min: number; max: number }]
  >) {
    const value = params[key];
    if (value === undefined || value === null || value === "") {
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < range.min || value > range.max) {
      return { error: `${key} must be a number from ${range.min} to ${range.max}.` };
    }
    settings[key] = value;
  }
  return { settings };
}

/** The request body's `voice_settings`, holding only what something set. */
function elevenLabsVoiceSettings(settings: VoiceSettings): Record<string, number> | undefined {
  const wire: Record<string, number> = {};
  for (const [key, value] of Object.entries(settings) as Array<[VoiceSettingName, number | undefined]>) {
    if (value !== undefined) {
      wire[WIRE_NAMES[key]] = value;
    }
  }
  return Object.keys(wire).length > 0 ? wire : undefined;
}

/** A failed ElevenLabs speech request, with what ElevenLabs said about it. */
class ElevenLabsSpeechError extends Error {
  constructor(readonly failure: ElevenLabsFailure) {
    super(`ElevenLabs TTS failed: ${failure.message ?? `${failure.status}`}`);
    this.name = "ElevenLabsSpeechError";
  }
}

/** One provider's render: the clip's bytes and what was sent, or the failure to return and why in a few words. */
type Rendered =
  | {
      ok: true;
      provider: SupportedProvider;
      voiceId: string;
      model: string;
      voiceSettings: VoiceSettings | undefined;
      notSent: VoiceSettingName[];
      mp3: Buffer;
    }
  | { ok: false; result: ReturnType<typeof fail>; why: string };

async function synthesizeElevenLabs(input: {
  text: string;
  voiceId: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  voiceSettings?: Record<string, number>;
  timeoutMs: number;
}): Promise<Buffer> {
  const base = (input.baseUrl ?? "https://api.elevenlabs.io").replace(/\/+$/, "");
  const url = `${base}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}?output_format=mp3_44100_128`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": input.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text: input.text,
        model_id: input.model,
        ...(input.voiceSettings ? { voice_settings: input.voiceSettings } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await readElevenLabsFailure(response);
      throw new ElevenLabsSpeechError({
        ...failure,
        message: failure.message ?? `${response.status} ${response.statusText}`,
      });
    }
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (error) {
    throw timedOutOr(error, "ElevenLabs", input.timeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

/** An aborted request is a timeout: say so, with the budget it ran out of. */
function timedOutOr(error: unknown, provider: string, timeoutMs: number): unknown {
  return error instanceof Error && error.name === "AbortError"
    ? new Error(`${provider} TTS timed out after ${timeoutMs / 1000} s.`, { cause: error })
    : error;
}

async function synthesizeOpenAI(input: {
  text: string;
  voiceId: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  timeoutMs: number;
}): Promise<Buffer> {
  // The connection's endpoint is OpenAI's API base, version included (voiceEndpoint in connection.ts), as
  // the OpenAI speech plugin builds it: one URL for one connection on every voice path.
  const base = (input.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const url = `${base}/audio/speech`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        model: input.model,
        voice: input.voiceId,
        input: input.text,
        response_format: "mp3",
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { error?: { message?: string } };
        detail = body.error?.message ?? detail;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(`OpenAI TTS failed: ${detail}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (error) {
    throw timedOutOr(error, "OpenAI", input.timeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

export { AUDIO_SAY_TOOL_NAME };

/**
 * Whether an `audio_say` result spoke: a clip was made and the player shows.
 * Every failure answers `{ error, message }`, so success is the absence of
 * `error`. Speak back reads it to stop asking for the clip once it exists
 * (#748, `agents/pi-embedded-runner/run/attach-trailing-model-context.ts`).
 */
export function isAudioSaySpokenResult(result: unknown): boolean {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  if (typeof first?.text !== "string") {
    return false;
  }
  try {
    const parsed = JSON.parse(first.text) as unknown;
    return Boolean(parsed) && typeof parsed === "object" && !("error" in (parsed as object));
  } catch {
    return false;
  }
}

export function createAudioSayTool(context: WorkspaceCallerContext = {}) {
  return {
    name: AUDIO_SAY_TOOL_NAME,
    label: "Speak Inline",
    description:
      "Render text to speech and save it as an MP3 in the workspace: a spoken reply, a pronunciation, or a narration or voiceover file. Call this before emitting reply text so the tool activity and successful inline player appear first in webchat. The web UI renders the result automatically at this tool call's position. Do not construct or paste an `<audio>` tag, and never announce a workspace path before this tool succeeds. After success the chat shows the spoken words in a voice quote under the player; reply text is only for anything you add. The default model is the agent's fast reply model; pass `model: \"narration\"` when delivery matters (narration, voiceover, emphasis, emotion). It speaks on the ElevenLabs or OpenAI connection made on the Accounts page. On `error: provider_not_connected`, tell the operator what its message says (connect the provider on the Accounts page, or add an API key to it), or connect it with the providers tool, then retry. Never use `oc_tts` for inline webchat audio; that tool attaches audio for messaging channels and produces nothing in webchat.",
    parameters: AudioSayInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const text = typeof params.text === "string" ? params.text.trim() : "";
      if (!text) {
        return fail("missing_text", "text is required.");
      }
      if (text.length > MAX_TEXT_CHARS) {
        return fail(
          "text_too_long",
          `audio_say takes up to ${MAX_TEXT_CHARS} characters per call. Render a longer script in sections, one call each.`,
        );
      }
      const requestedSettings = readVoiceSettings(params);
      if ("error" in requestedSettings) {
        return fail("invalid_voice_settings", requestedSettings.error);
      }
      const clipName = readClipName(params);
      if ("error" in clipName) {
        return fail("invalid_filename", clipName.error);
      }

      const agentId = context.agentId?.trim() || "main";

      // Resolve and authorise the write target before making a billable TTS
      // request. An explicit unrelated Workspace must fail without generating
      // audio first.
      const explicitWsId =
        typeof params.workspaceId === "string" && params.workspaceId.trim() ? params.workspaceId.trim() : undefined;
      let workspaceId = explicitWsId ?? getAgentWorkspaceIdSync(agentId) ?? undefined;
      if (!workspaceId) {
        const defaultWs = await ensureDefaultWorkspace();
        workspaceId = defaultWs.id;
      }
      let ref: WorkspaceRef;
      try {
        const { workspace } = await requireWorkspaceAccess(workspaceId, context, "manage");
        workspaceId = workspace.id;
        ref = { provider: "local", uri: workspace.localPath };
      } catch (error) {
        return fail("workspace_access_denied", (error as Error).message);
      }

      // The voice providers whose connection can serve now.
      const availableProviders = connectedVoiceProviders().filter((p): p is SupportedProvider =>
        (SUPPORTED as string[]).includes(p),
      );
      // A provider the call names must be connected: never a silent switch to another.
      const explicit = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
      const explicitStatus =
        explicit && (SUPPORTED as string[]).includes(explicit) ? voiceConnectionStatus(explicit) : undefined;
      if (explicitStatus && !explicitStatus.connected) {
        return fail("provider_not_connected", explicitStatus.message, {
          provider: explicit,
          reason: explicitStatus.reason,
        });
      }
      if (availableProviders.length === 0) {
        return fail(
          "provider_not_connected",
          "No voice provider is connected. Ask the operator to connect ElevenLabs or OpenAI on the Accounts page (Admin → Accounts), or connect one with the providers tool, then retry.",
          { supportedProviders: SUPPORTED, recommended: "elevenlabs" },
        );
      }

      // Provider selection. A provider the call names, and the provider of the agent's own voice, are chosen on purpose:
      // each speaks the clip or nothing does, and neither is ever moved to another provider's voice. Anything else
      // follows the one Spoken replies list, the next row serving when one cannot.
      const agentVoice = getAgentVoiceConfig(agentId);
      const cfg = loadConfig();
      const own = agentVoice?.ttsProvider?.trim().toLowerCase() || undefined;
      let candidates: SupportedProvider[];
      let list: ReturnType<typeof readSpeechOrder> | undefined;
      const failed: SpeechAttemptFailure[] = [];
      if (explicit && !(SUPPORTED as string[]).includes(explicit)) {
        // A provider the call names is a choice on purpose: one this tool cannot render on is refused, never swapped
        // for the list's choice.
        return fail(
          "unsupported_provider",
          `audio_say renders on OpenAI or ElevenLabs only, not on ${explicit}. Name one of those, or leave the provider out to use the Spoken replies list.`,
          { provider: explicit, supportedProviders: SUPPORTED },
        );
      }
      // A provider the operator turned off for spoken replies renders nothing, named or the agent's own.
      const offFor = explicit || own;
      if (offFor && isTurnedOffForKind("spoken-replies", offFor)) {
        return fail("provider_turned_off", turnedOffRefusal("spoken-replies", offFor), { provider: offFor });
      }
      if (explicit) {
        candidates = [explicit as SupportedProvider];
      } else if (own) {
        const status = (SUPPORTED as string[]).includes(own) ? voiceConnectionStatus(own) : undefined;
        if (!status || !status.connected) {
          return fail(
            "agent_voice_unavailable",
            `This agent's own voice is on ${own}, which ${
              status && !status.connected ? `cannot speak now: ${status.message}` : "audio_say cannot render."
            } The clip was not made on another provider, because a voice is never moved to another provider's. Fix the provider, or change the agent's voice with voice_setup.`,
            { provider: own, ...(status && !status.connected ? { reason: status.reason } : {}) },
          );
        }
        candidates = [own as SupportedProvider];
      } else {
        list = readSpeechOrder(cfg, {
          // The voice connection's answer, the one every other check in this tool reads.
          blockOf: (provider) => {
            if (!provider.connection) {
              return undefined;
            }
            const status = voiceConnectionStatus(provider.connection);
            return status.connected ? undefined : status.reason;
          },
        });
        candidates = [];
        for (const key of list.candidates) {
          if ((SUPPORTED as string[]).includes(key) && availableProviders.includes(key as SupportedProvider)) {
            candidates.push(key as SupportedProvider);
          } else if (!(SUPPORTED as string[]).includes(key)) {
            // A row of the list that is a speech provider, but not one this tool renders on.
            failed.push({ provider: key, why: "audio_say renders on OpenAI or ElevenLabs only" });
          }
        }
      }
      if (candidates.length === 0) {
        return fail(
          "no_supported_provider",
          list
            ? "No provider in the Spoken replies list (Voice Models > Speech) that audio_say renders on can serve now: OpenAI or ElevenLabs must be connected and used automatically, above the list's line."
            : "No connected voice provider can render speech.",
          { supportedProviders: SUPPORTED },
        );
      }
      // A voice id or a model id the call names belongs to one provider: sent to the next row it would only fail again.
      const namedVoiceOrModel =
        (typeof params.voiceId === "string" && params.voiceId.trim() !== "") ||
        (typeof params.model === "string" && params.model.trim() !== "" && !isNarrationModelAlias(params.model.trim()));
      if (list && namedVoiceOrModel) {
        candidates = candidates.slice(0, 1);
      }

      /** One provider's render, start to finish: its connection, voice, model and settings, then the request. */
      const renderOn = async (provider: SupportedProvider): Promise<Rendered> => {
        // `why` is the few fixed words a notice to the operator may carry: never the provider's own message.
        const refuse = (
          code: string,
          message: string,
          extra?: Record<string, unknown>,
          why = "its render failed",
        ): Rendered => ({
          ok: false,
          result: fail(code, message, extra),
          why,
        });
        // The key and endpoint from the provider's connection.
        let apiKey: string;
        let baseUrl: string | undefined;
        try {
          // The account is chosen for spoken replies: one kept out of them never renders a row the list chose by
          // itself. A provider the call or the agent's own voice names, or one the operator allowed, is on purpose.
          const named = list === undefined;
          const allowed =
            !named && list.order.routable.some((state) => state.row.key === provider && state.decidedBy === "allowed");
          const use = rowUse("spoken-replies", { named, allowed });
          const connection = await resolveVoiceConnection(provider, use);
          apiKey = connection.apiKey; // secret-scan-ok: the connection's key passed on, no literal
          baseUrl = connection.baseUrl;
        } catch (error) {
          if (error instanceof VoiceConnectionError) {
            return refuse(
              "provider_not_connected",
              error.message,
              { provider, reason: error.reason },
              "its connection cannot serve",
            );
          }
          return refuse("connection_failed", (error as Error).message, undefined, "its connection failed");
        }

        // Voice + model selection. A stored value is provider-specific, so it
        // counts only when the agent's ttsProvider is the provider chosen.
        const storedVoice = agentVoice?.ttsProvider === provider ? agentVoice : undefined;
        const voiceId =
          (typeof params.voiceId === "string" && params.voiceId.trim()) ||
          storedVoice?.ttsVoiceId ||
          // A premade voice every plan renders (the canon says why it is not Rachel).
          HOUSE_SPEECH_VOICES[provider];
        const requestedModel = typeof params.model === "string" ? params.model.trim() : "";
        const narrationRoute = isNarrationModelAlias(requestedModel);
        const replyDefault = defaultVoiceModelFor(cfg, "speech", provider);
        const narrationDefault = defaultVoiceModelFor(cfg, "narration", provider);
        const chosen = narrationRoute
          ? storedVoice?.narrationModel || narrationDefault
          : requestedModel || storedVoice?.ttsModel || replyDefault;
        if (!chosen) {
          return refuse(
            "no_model",
            `The model catalogue names no ${provider} ${narrationRoute ? "narration" : "speech"} model. Pass a model id, or store one with voice_setup set_voice.`,
            { provider },
            "it has no speech model",
          );
        }
        const model = curatedKindDispatchId("speech", provider, chosen);

        // Voice settings are ElevenLabs'. Only what the call (or, on the
        // narration route, the agent's narrationStability) sets is sent; the
        // rest stays the voice's stored setting.
        let voiceSettings: VoiceSettings | undefined;
        if (provider === "elevenlabs") {
          voiceSettings = { ...requestedSettings.settings };
          const storedStability = storedVoice?.narrationStability;
          if (voiceSettings.stability === undefined && narrationRoute && typeof storedStability === "number") {
            voiceSettings.stability = storedStability;
          }
        }
        // Only the settings the model's catalogue row takes, where it says. The
        // rest are not sent, and the result names them.
        const notSent: VoiceSettingName[] = [];
        if (voiceSettings) {
          const settings = voiceSettings;
          const kept = speechVoiceSettingsToSend(
            "elevenlabs",
            model,
            elevenLabsVoiceSettings(settings) ?? {},
            "audio_say",
          );
          for (const key of Object.keys(settings) as VoiceSettingName[]) {
            if (settings[key] !== undefined && !(WIRE_NAMES[key] in kept)) {
              notSent.push(key);
              delete settings[key];
            }
          }
        }
        const wireVoiceSettings = voiceSettings ? elevenLabsVoiceSettings(voiceSettings) : undefined;
        const onNarrationModel = model === narrationDefault && model !== replyDefault;
        const timeoutMs = narrationRoute || onNarrationModel ? NARRATION_TIMEOUT_MS : REPLY_TIMEOUT_MS;

        // Synthesize.
        let mp3: Buffer;
        try {
          mp3 =
            provider === "elevenlabs"
              ? await synthesizeElevenLabs({
                  text,
                  voiceId,
                  model,
                  apiKey,
                  baseUrl,
                  voiceSettings: wireVoiceSettings,
                  timeoutMs,
                })
              : await synthesizeOpenAI({ text, voiceId, model, apiKey, baseUrl, timeoutMs });
        } catch (error) {
          const kind = error instanceof ElevenLabsSpeechError ? classifyElevenLabsFailure(error.failure) : "other";
          const said = error instanceof ElevenLabsSpeechError ? (error.failure.message ?? "") : "";
          if (error instanceof ElevenLabsSpeechError) {
            // ElevenLabs' own status and code, and how they were read: what to
            // check when a refusal reaches the agent under the wrong name. The
            // voice and model are ids; the key and the text never appear.
            log.warn(
              `audio_say: ElevenLabs refused the render: HTTP ${error.failure.status}, code ${error.failure.code ?? "(none)"}, read as ${kind} (voice ${voiceId}, model ${model})`,
            );
          }
          if (kind === "plan_limit") {
            return refuse(
              "plan_limit",
              `The ElevenLabs plan on this key does not include this request (${said}). The key works: use a model or setting the plan includes, or ask the operator to upgrade the plan.`,
              { provider, model },
              "its plan does not include the request",
            );
          }
          if (kind === "voice_needs_paid_plan") {
            return refuse(
              "voice_needs_paid_plan",
              `ElevenLabs will not render voice '${voiceId}' on the account's plan (${said}). The key works and the account is not out of credits: pick a voice the plan includes, such as one of ElevenLabs' premade voices (voice_setup list_voices shows each voice's category), or ask the operator to upgrade the ElevenLabs plan.`,
              { provider, model, voiceId },
              "its plan cannot use the voice",
            );
          }
          if (kind === "out_of_credits") {
            return refuse(
              "out_of_credits",
              `The ElevenLabs account has no credits left for this request (${said}). The key works: the operator can top up or wait for the plan's reset.`,
              { provider, model },
              "it has no credits left",
            );
          }
          return refuse(
            "tts_failed",
            (error as Error).message,
            { provider, voiceId },
            /timed out/i.test((error as Error).message) ? "it timed out" : "its request failed",
          );
        }

        return { ok: true, provider, voiceId, model, voiceSettings, notSent, mp3 };
      };

      let rendered: Extract<Rendered, { ok: true }> | undefined;
      let first: Extract<Rendered, { ok: false }> | undefined;
      for (const provider of candidates) {
        const attempt = await renderOn(provider);
        if (attempt.ok) {
          rendered = attempt;
          break;
        }
        first ??= attempt;
        failed.push({ provider, why: attempt.why });
      }
      if (!rendered) {
        // Every provider failed: the first one's own failure is the answer, as it was when it was the only one.
        return (first as Extract<Rendered, { ok: false }>).result;
      }
      const { provider, voiceId, model, voiceSettings, notSent, mp3 } = rendered;
      // Spoken on a later row than the list's first: say so, with why each row ahead did not.
      const notice = list
        ? speechFallbackNotice({ order: list.order, providers: list.providers, used: provider, failed })
        : undefined;

      // File path: audio/<yyyymmdd>-<hhmmss>-<slug>.mp3 to keep clips browsable.
      const now = new Date();
      const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, "");
      const baseName = clipName.name || `${stamp}-${slugify(text)}`;
      const relPath = `audio/${baseName}.mp3`;

      let written: { path: string; size: number; modifiedAt: string };
      try {
        // The guarded commit the workspace file tools use: physical
        // containment and no linked component, asserted again just before the
        // bytes land, so an `audio` that is a symlink out of the Workspace is
        // refused rather than written through.
        written = await writeWorkspaceFileFromBuffer(ref, relPath, mp3, true, revalidateWorkspaceCommit);
      } catch (error) {
        return fail("write_failed", (error as Error).message);
      }
      emitWorkspaceFilesUpdated(workspaceId, { action: "write", path: relPath });

      const workspaceUrl = workspaceFileUrl(workspaceId, relPath);
      const workspaceLink = workspaceMarkdownLink(path.basename(relPath), workspaceId, relPath);

      // ElevenLabs and OpenAI both default to ~128 kbps MP3, so ~16 KB/s.
      const approxSeconds = Math.round(written.size / 16000);
      // Every clip gets the compact player and opts into autoplay, whatever
      // its length: the compact player expands to the full timeline, speed
      // and volume, and a Speak back reply that does not autoplay is not
      // spoken (#77). The UI still gates autoplay against an authoritative
      // history baseline and selects only a newly observed source in the
      // latest turn, so the flag is permission to try, not a mandate. The
      // tool-call arguments remain the transcript authority, so the generated
      // player tag carries no caption or title.
      const audioTag = `<audio controls data-compact="1" data-autoplay="1" src="${workspaceUrl}"></audio>`;

      return ok({
        provider,
        voiceId,
        model,
        // What was sent, in this tool's parameter names, so an approved read
        // can be repeated exactly. A setting not listed was the voice's own.
        ...(voiceSettings ? { voiceSettings } : {}),
        // Settings the call set that the model does not take (from its catalogue row).
        ...(notSent.length > 0 ? { voiceSettingsNotSent: notSent } : {}),
        // Spoken on a later row of the Spoken replies list than the first: the answer says so.
        ...(notice ? { notice } : {}),
        workspaceId,
        path: written.path,
        sizeBytes: written.size,
        approxSeconds,
        workspaceUrl,
        workspaceLink,
        audioTag,
        hint: "The web UI renders this successful result automatically at the tool call's position. Do not paste or reconstruct audioTag, and do not add workspaceLink unless the operator explicitly asks for the file. The clip appears as a compact speaker control with a rotating border while playing, its adjacent disclosure opening the full playback controls inline, and the spoken words show in a voice quote under it. Write reply text only for anything you add, such as detail, a list or a link.",
      });
    },
  };
}
