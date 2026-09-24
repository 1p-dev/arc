/**
 * Tool: audio_say
 *
 * Generate a short TTS clip and save it as an MP3 in a workspace. The result
 * includes audio metadata consumed automatically by the web UI. The agent
 * writes the spoken wording as ordinary reply text and never predicts a media
 * tag before the tool has finished.
 *
 * Provider selection is open: whichever credential is configured wins. Explicit
 * provider arg > agent voice-config ttsProvider > first available credential.
 * Voice selection mirrors voice calls: explicit voiceId > agent voice-config
 * ttsVoiceId > provider's house default.
 *
 * On no credential the tool returns a structured error the agent can react to
 * (prompt the operator for a key, save it via voice_setup, retry).
 */

import * as path from "node:path";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import type { WorkspaceRef } from "../orchestration/types.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../workspaces/access.js";
import { writeWorkspaceFileFromBuffer } from "../workspaces/files.js";
import { ensureDefaultWorkspace, getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import { getAgentVoiceConfig } from "./config.js";
import { listVoiceCredentials, resolveVoiceCredentials } from "./credentials.js";

type SupportedProvider = "elevenlabs" | "openai";
const SUPPORTED: SupportedProvider[] = ["elevenlabs", "openai"];

const HOUSE_DEFAULTS: Record<SupportedProvider, { voiceId: string; model: string }> = {
  // Rachel — ElevenLabs' stock voice, present on every account.
  elevenlabs: { voiceId: "21m00Tcm4TlvDq8ikWAM", model: "eleven_turbo_v2_5" },
  openai: { voiceId: "alloy", model: "gpt-4o-mini-tts" },
};

const AudioSayInput = {
  type: "object",
  required: ["text"],
  properties: {
    text: {
      type: "string",
      description:
        "What to speak. Keep short (a sentence or two) -- this is for inline replies, not long-form narration.",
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
        "Optional provider override. Default: agent voice-config ttsProvider, else whichever provider has a credential configured.",
    },
    model: {
      type: "string",
      description: "Optional model override. Default: provider's house default (eleven_turbo_v2_5 / gpt-4o-mini-tts).",
    },
    workspaceId: {
      type: "string",
      description: "Optional workspace to save into. Default: the agent's own workspace, else the default workspace.",
    },
    filename: {
      type: "string",
      description: "Optional filename (without extension). Default: derived from text + timestamp.",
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

function pickProvider(
  explicit: string | undefined,
  agentDefault: string | undefined,
  available: SupportedProvider[],
): SupportedProvider | null {
  const tryOne = (p?: string): SupportedProvider | null => {
    if (!p) {
      return null;
    }
    const lower = p.toLowerCase() as SupportedProvider;
    return available.includes(lower) ? lower : null;
  };
  return tryOne(explicit) ?? tryOne(agentDefault) ?? available[0] ?? null;
}

async function synthesizeElevenLabs(input: {
  text: string;
  voiceId: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
}): Promise<Buffer> {
  const base = (input.baseUrl ?? "https://api.elevenlabs.io").replace(/\/+$/, "");
  const url = `${base}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}?output_format=mp3_44100_128`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": input.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({ text: input.text, model_id: input.model }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`;
      try {
        const body = (await response.json()) as { detail?: { message?: string }; message?: string };
        detail = body.detail?.message ?? body.message ?? detail;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(`ElevenLabs TTS failed: ${detail}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } finally {
    clearTimeout(timeout);
  }
}

async function synthesizeOpenAI(input: {
  text: string;
  voiceId: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
}): Promise<Buffer> {
  const base = (input.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  const url = `${base}/v1/audio/speech`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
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
  } finally {
    clearTimeout(timeout);
  }
}

/** Words compared for "already spoken": case and runs of spacing do not count. */
function spokenKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function isSuccessfulResult(result: { content: Array<{ text: string }> }): boolean {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    return !("error" in parsed);
  } catch {
    return false;
  }
}

const AUDIO_SAY_TOOL_NAME = "audio_say";

/**
 * The tool, with the same words spoken at most once per run (#748).
 *
 * In Speak back the standing "call audio_say first" line is read again after
 * every tool result, and a model that obeyed it again produced one reply with
 * dozens of identical clips; every success had a fresh file name, so no loop
 * guard saw a repeat. The tool is built per attempt, so this record is the
 * run's: a repeat is answered without a TTS call or a file, and says to write
 * the reply now. Different words, a later run, and a retry after a failure are
 * all spoken as before. A claim is taken before the call so two parallel
 * identical calls make one clip.
 */
export function createAudioSayTool(context: WorkspaceCallerContext = {}) {
  const tool = createSpeaker(context);
  const claimed = new Set<string>();
  return {
    ...tool,
    name: AUDIO_SAY_TOOL_NAME,
    async execute(id: string, params: Record<string, unknown>) {
      const key = typeof params.text === "string" ? spokenKey(params.text) : "";
      if (key && claimed.has(key)) {
        return fail(
          "already_spoken",
          "These exact words were already spoken for this reply and the player is showing, so do not call audio_say again for this reply. Write the same wording as ordinary reply text now.",
        );
      }
      if (key) {
        claimed.add(key);
      }
      try {
        const result = await tool.execute(id, params);
        if (key && !isSuccessfulResult(result)) {
          claimed.delete(key);
        }
        return result;
      } catch (error) {
        claimed.delete(key);
        throw error;
      }
    },
  };
}

function createSpeaker(context: WorkspaceCallerContext) {
  return {
    name: AUDIO_SAY_TOOL_NAME,
    label: "Speak Inline",
    description:
      "Generate a short TTS audio clip and save it as an MP3 in the workspace. Call this before emitting reply text so the tool activity and successful inline player appear first in webchat. The web UI renders the result automatically at this tool call's position. Do not construct or paste an `<audio>` tag, and never announce a workspace path before this tool succeeds. After success, put the exact spoken wording in your normal reply text. Use for pronunciations, short voice replies, and ambience-style answers. The tool detects configured ElevenLabs or OpenAI credentials. On `error: no_credential`, collect the key with a `user_prompt` secret field, pass its native `credentialRef` to `voice_setup save_credential`, then retry. Never use `oc_tts` for inline webchat audio; that tool attaches audio for messaging channels and produces nothing in webchat.",
    parameters: AudioSayInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const text = typeof params.text === "string" ? params.text.trim() : "";
      if (!text) {
        return fail("missing_text", "text is required.");
      }
      if (text.length > 4000) {
        return fail("text_too_long", "Keep text under 4000 chars for inline audio.");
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

      // Enumerate available credentials. Empty list -> no provider configured.
      const credentials = listVoiceCredentials();
      const availableProviders = Array.from(new Set(credentials.map((c) => c.provider))).filter(
        (p): p is SupportedProvider => (SUPPORTED as string[]).includes(p),
      );

      if (availableProviders.length === 0) {
        return fail(
          "no_credential",
          "No TTS provider credential configured. Collect an ElevenLabs or OpenAI API key with user_prompt type:secret, then save its native reference with voice_setup({ action: 'save_credential', provider, credentialRef }) and retry.",
          {
            supportedProviders: SUPPORTED,
            recommended: "elevenlabs",
            keyUrls: {
              elevenlabs: "https://elevenlabs.io/app/settings/api-keys",
              openai: "https://platform.openai.com/api-keys",
            },
          },
        );
      }

      // Provider selection: explicit > agent voice-config > first available.
      const agentVoice = getAgentVoiceConfig(agentId);
      const provider = pickProvider(params.provider as string | undefined, agentVoice?.ttsProvider, availableProviders);
      if (!provider) {
        return fail("no_supported_provider", "Configured credentials are not for a supported TTS provider.", {
          supportedProviders: SUPPORTED,
          configuredProviders: Array.from(new Set(credentials.map((c) => c.provider))),
        });
      }

      // Resolve API key for the chosen provider.
      let apiKey: string | undefined;
      let baseUrl: string | undefined;
      try {
        const resolved = await resolveVoiceCredentials({ ttsProvider: provider });
        apiKey = resolved.ttsApiKey;
        baseUrl = resolved.ttsBaseUrl;
      } catch (error) {
        return fail("credential_resolve_failed", (error as Error).message);
      }
      if (!apiKey) {
        return fail("no_credential", `No ${provider} credential available.`, { supportedProviders: SUPPORTED });
      }

      // Voice + model selection.
      const houseDefault = HOUSE_DEFAULTS[provider];
      const voiceId =
        (typeof params.voiceId === "string" && params.voiceId.trim()) ||
        (agentVoice?.ttsProvider === provider ? agentVoice?.ttsVoiceId : undefined) ||
        houseDefault.voiceId;
      const model =
        (typeof params.model === "string" && params.model.trim()) ||
        (agentVoice?.ttsProvider === provider ? agentVoice?.ttsModel : undefined) ||
        houseDefault.model;

      // Synthesize.
      let mp3: Buffer;
      try {
        mp3 =
          provider === "elevenlabs"
            ? await synthesizeElevenLabs({ text, voiceId, model, apiKey, baseUrl })
            : await synthesizeOpenAI({ text, voiceId, model, apiKey, baseUrl });
      } catch (error) {
        return fail("tts_failed", (error as Error).message, { provider, voiceId });
      }

      // File path: audio/<yyyymmdd>-<hhmmss>-<slug>.mp3 to keep clips browsable.
      const explicitFilename =
        typeof params.filename === "string" && params.filename.trim()
          ? params.filename.trim().replace(/\.mp3$/i, "")
          : "";
      const now = new Date();
      const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, "");
      const baseName = explicitFilename || `${stamp}-${slugify(text)}`;
      const relPath = `audio/${baseName}.mp3`;

      let written: { path: string; size: number; modifiedAt: string };
      try {
        written = await writeWorkspaceFileFromBuffer(ref, relPath, mp3, true);
      } catch (error) {
        return fail("write_failed", (error as Error).message);
      }
      emitWorkspaceFilesUpdated(workspaceId, { action: "write", path: relPath });

      const workspaceUrl = `workspace://${workspaceId}/${relPath}`;
      const workspaceLink = `[${path.basename(relPath)}](${workspaceUrl})`;

      // Pick the player widget based on rough duration. ElevenLabs and OpenAI
      // both default to ~128 kbps MP3, so ~16 KB/s. Clips at or under 60 s
      // (~960 KB) render with the compact native HTML5 player; longer clips
      // get the full WaveSurfer viewer with speed controls. The 1 MB cutoff
      // is forgiving for jitter in bitrate/encoder padding.
      const COMPACT_THRESHOLD_BYTES = 1024 * 1024;
      const compact = written.size <= COMPACT_THRESHOLD_BYTES;
      const approxSeconds = Math.round(written.size / 16000);
      // Autoplay opt-in only for compact (short) clips. The UI still gates
      // autoplay against an authoritative history baseline and selects only a
      // newly observed source in the latest turn, so this flag is permission
      // to try, not a mandate. The tool-call arguments remain the transcript
      // authority, so the generated player tag carries no caption or title.
      const audioTag = compact
        ? `<audio controls data-compact="1" data-autoplay="1" src="${workspaceUrl}"></audio>`
        : `<audio controls src="${workspaceUrl}"></audio>`;

      return ok({
        provider,
        voiceId,
        model,
        workspaceId,
        path: written.path,
        sizeBytes: written.size,
        approxSeconds,
        compact,
        workspaceUrl,
        workspaceLink,
        audioTag,
        hint: "The web UI renders this successful result automatically at the tool call's position. Do not paste or reconstruct audioTag, and do not add workspaceLink unless the operator explicitly asks for the file. Now write the exact spoken wording as ordinary reply text after the player. Short clips appear as a compact speaker control with a rotating border while playing; its adjacent disclosure opens the full playback controls inline.",
      });
    },
  };
}
