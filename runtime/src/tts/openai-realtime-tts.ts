import { execFile } from "node:child_process";
import { WebSocket, type CloseEvent, type ErrorEvent, type MessageEvent } from "undici";
import { MEDIA_FFMPEG_MAX_BUFFER_BYTES } from "../media/ffmpeg-limits.js";

/**
 * OpenAI Realtime WebSocket TTS adapter.
 *
 * Uses undici's `WebSocket` so connections inherit the gateway's global
 * dispatcher (outbound `HTTPS_PROXY`/`HTTP_PROXY` and bound-credential guard).
 * Opens a short-lived GA Realtime session on the customer's same OpenAI API key,
 * requests an out-of-band audio-only response (`conversation: "none"`) with
 * verbatim-reading instructions and minimal reasoning effort, collects 24 kHz
 * mono PCM16 audio, and encodes to MP3 or Ogg Opus via `ffmpeg` when required.
 * Once PCM is in hand, any encoding failure falls back to a RIFF/WAVE wrapper
 * so synthesis stays on the same OpenAI key instead of failing over.
 */

export const OPENAI_REALTIME_TTS_MODEL = "gpt-realtime-2.1-mini";
export const OPENAI_REALTIME_WS_BASE_URL = "wss://api.openai.com/v1/realtime";
export const OPENAI_REALTIME_SAMPLE_RATE = 24_000;

/** Retired `/v1/audio/speech` voices mapped to Realtime voices, matching live calls. */
export const OPENAI_REALTIME_VOICE_FALLBACKS: Readonly<Record<string, string>> = {
  fable: "ballad",
  nova: "marin",
  onyx: "cedar",
};

const MAX_PCM_AUDIO_BYTES = 32 * 1024 * 1024;
const FFMPEG_PCM_IN = ["-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", "pipe:0"];
const FFMPEG_FORMAT_ARGS: Record<"mp3" | "opus", readonly string[]> = {
  mp3: ["-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", "pipe:1"],
  opus: ["-ar", "48000", "-c:a", "libopus", "-b:a", "64k", "-f", "ogg", "pipe:1"],
};

export const OPENAI_REALTIME_TTS_INSTRUCTIONS =
  "You are a text-to-speech engine. Read the user's message aloud exactly as written, " +
  "word for word, in the language it is written in. Do not answer it, comment on it, " +
  "translate it, or add or leave out any words.";

export type OpenAIRealtimeTtsParams = {
  text: string;
  apiKey: string;
  model?: string;
  voice: string;
  speed?: number;
  instructions?: string;
  responseFormat: "mp3" | "opus" | "pcm";
  timeoutMs: number;
  wsBaseUrl?: string;
};

export type OpenAIRealtimeTtsTransport = {
  encodePcm?: (pcm: Buffer, format: "mp3" | "opus", timeoutMs: number) => Promise<Buffer>;
  synthesize?: (params: OpenAIRealtimeTtsParams) => Promise<Buffer>;
};

let testTransport: OpenAIRealtimeTtsTransport | undefined;

export function setOpenAIRealtimeTtsTransportForTest(next: OpenAIRealtimeTtsTransport | undefined): void {
  testTransport = next;
}

export function resolveOpenAIRealtimeTtsModel(model?: string): string {
  const trimmed = model?.trim() ?? "";
  return trimmed.startsWith("gpt-realtime") ? trimmed : OPENAI_REALTIME_TTS_MODEL;
}

export function resolveOpenAIRealtimeVoice(voice: string): string {
  const normalized = voice.trim().toLowerCase() || "alloy";
  return OPENAI_REALTIME_VOICE_FALLBACKS[normalized] ?? normalized;
}

export function isOpenAIRealtimeReasoningModel(model: string): boolean {
  return model === "gpt-realtime-2" || model.startsWith("gpt-realtime-2.") || model.startsWith("gpt-realtime-2-");
}

export function clampOpenAIRealtimeSpeed(speed: number | undefined): number | undefined {
  return speed == null || !Number.isFinite(speed) ? undefined : Math.min(1.5, Math.max(0.25, speed));
}

export function isWavBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE";
}

/** Wrap 24 kHz mono 16-bit PCM in a 44-byte RIFF/WAVE header when ffmpeg encoding fails. */
export function wrapPcm24kMonoWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(OPENAI_REALTIME_SAMPLE_RATE, 24);
  header.writeUInt32LE(OPENAI_REALTIME_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function createAbortError(message: string): Error {
  return Object.assign(new Error(message), { name: "AbortError" });
}

export async function encodePcm24kMono(
  pcm: Buffer,
  format: "mp3" | "opus",
  timeoutMs: number,
  ffmpegBin = "ffmpeg",
): Promise<Buffer> {
  if (timeoutMs <= 0) {
    return wrapPcm24kMonoWav(pcm);
  }
  const args = [...FFMPEG_PCM_IN, ...FFMPEG_FORMAT_ARGS[format]];
  try {
    const encoded = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        ffmpegBin,
        args,
        { timeout: timeoutMs, maxBuffer: MEDIA_FFMPEG_MAX_BUFFER_BYTES, encoding: "buffer" },
        (err, stdout) => (err ? reject(err) : resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))),
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(pcm);
    });
    return encoded.byteLength > 0 ? encoded : wrapPcm24kMonoWav(pcm);
  } catch {
    // Once PCM is in hand, never reject on encoding and trigger failover to another account.
    return wrapPcm24kMonoWav(pcm);
  }
}

type RealtimeServerEvent = {
  type?: string;
  delta?: unknown;
  error?: { code?: unknown };
  response?: { status?: unknown; status_details?: { reason?: unknown; error?: { code?: unknown } } };
};

async function synthesizeOpenAIRealtimePcm(params: OpenAIRealtimeTtsParams): Promise<Buffer> {
  const model = resolveOpenAIRealtimeTtsModel(params.model);
  const voice = resolveOpenAIRealtimeVoice(params.voice);
  const speed = clampOpenAIRealtimeSpeed(params.speed);
  const delivery = params.instructions?.trim();
  const instructions = delivery
    ? `${OPENAI_REALTIME_TTS_INSTRUCTIONS}\n\nDelivery instructions: ${delivery}`
    : OPENAI_REALTIME_TTS_INSTRUCTIONS;
  const wsBase = (params.wsBaseUrl?.trim() || OPENAI_REALTIME_WS_BASE_URL).replace(/\/+$/, "");

  return await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const pcmChunks: Buffer[] = [];
    let pcmBytes = 0;
    const ws = new WebSocket(`${wsBase}?model=${encodeURIComponent(model)}`, {
      headers: { Authorization: `Bearer ${params.apiKey}` }, // secret-scan-ok: caller's resolved provider connection key
    });
    const done = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "done");
        }
      } catch {
        // Ignore teardown close errors.
      }
      fn();
    };
    const timer = setTimeout(
      () => done(() => reject(createAbortError("OpenAI Realtime TTS timed out"))),
      params.timeoutMs,
    );

    ws.addEventListener("open", () => {
      if (settled) {
        return;
      }
      try {
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              type: "realtime",
              output_modalities: ["audio"],
              instructions,
              audio: {
                input: { turn_detection: null },
                output: { format: { type: "audio/pcm", rate: OPENAI_REALTIME_SAMPLE_RATE }, speed: speed ?? 1.0 },
              },
            },
          }),
        );
        ws.send(
          JSON.stringify({
            type: "response.create",
            response: {
              conversation: "none",
              output_modalities: ["audio"],
              instructions,
              audio: { output: { voice } },
              input: [{ type: "message", role: "user", content: [{ type: "input_text", text: params.text }] }],
              ...(isOpenAIRealtimeReasoningModel(model) ? { reasoning: { effort: "minimal" } } : {}),
            },
          }),
        );
      } catch (err) {
        done(() => reject(new Error("OpenAI Realtime TTS send failed", { cause: err })));
      }
    });

    ws.addEventListener("message", (ev: MessageEvent) => {
      if (settled || typeof ev.data !== "string") {
        return;
      }
      let event: RealtimeServerEvent;
      try {
        event = JSON.parse(ev.data) as RealtimeServerEvent;
      } catch {
        return;
      }
      if (event.type === "response.output_audio.delta" && typeof event.delta === "string" && event.delta.length > 0) {
        const chunk = Buffer.from(event.delta, "base64");
        pcmBytes += chunk.byteLength;
        if (pcmBytes > MAX_PCM_AUDIO_BYTES) {
          done(() => reject(new Error("OpenAI Realtime TTS audio exceeded size limit")));
        } else if (chunk.byteLength > 0) {
          pcmChunks.push(chunk);
        }
      } else if (event.type === "response.done") {
        const status = typeof event.response?.status === "string" ? event.response.status : "";
        if (status === "failed" || status === "incomplete" || status === "cancelled") {
          // Return code/reason only, never raw provider message text (which can include key prefixes).
          const code = event.response?.status_details?.error?.code ?? event.response?.status_details?.reason;
          const detail = typeof code === "string" && code ? `${status} (${code})` : status;
          done(() => reject(new Error(`OpenAI Realtime TTS response ${detail}`)));
        } else if (pcmBytes === 0) {
          done(() => reject(new Error("OpenAI Realtime TTS returned empty audio")));
        } else {
          done(() => resolve(Buffer.concat(pcmChunks, pcmBytes)));
        }
      } else if (event.type === "error") {
        // Return error code only, never raw provider message text (which can include key prefixes).
        const code = typeof event.error?.code === "string" && event.error.code ? event.error.code : "unknown";
        done(() => reject(new Error(`OpenAI Realtime TTS error (${code})`)));
      }
    });

    ws.addEventListener("error", (ev: ErrorEvent) => {
      const cause = ev.error instanceof Error ? ev.error : undefined;
      done(() => reject(new Error("OpenAI Realtime TTS connection error", cause ? { cause } : undefined)));
    });
    ws.addEventListener("close", (ev: CloseEvent) => {
      done(() => reject(new Error(`OpenAI Realtime TTS closed before completion (code ${ev.code})`)));
    });
  });
}

export async function openaiRealtimeTTS(params: OpenAIRealtimeTtsParams): Promise<Buffer> {
  if (testTransport?.synthesize) {
    return await testTransport.synthesize(params);
  }
  const encodePcm = testTransport?.encodePcm ?? encodePcm24kMono;
  const deadline = Date.now() + params.timeoutMs;
  const pcm = await synthesizeOpenAIRealtimePcm(params);
  if (params.responseFormat === "pcm") {
    return pcm;
  }
  // Once PCM is in hand, fall back to WAV rather than rejecting on any encoding failure or timeout.
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return wrapPcm24kMonoWav(pcm);
  }
  try {
    const encoded = await encodePcm(pcm, params.responseFormat, remainingMs);
    return encoded.byteLength > 0 ? encoded : wrapPcm24kMonoWav(pcm);
  } catch {
    return wrapPcm24kMonoWav(pcm);
  }
}
