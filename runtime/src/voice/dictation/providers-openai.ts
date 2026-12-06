/**
 * OpenAI Realtime GA transcription adapter (`wss://api.openai.com/v1/realtime?intent=transcription`).
 *
 * Uses the GA `session.update` shape (`type: "transcription"`, `audio.input.format`,
 * `audio.input.transcription`, `server_vad`) matching `stt-openai-realtime.ts` and
 * upsamples 16 kHz browser PCM16 to 24 kHz PCM16 expected by OpenAI Realtime.
 * Leaves `audio.input.transcription.prompt` wired to the `DictationContext.prompt` seam.
 */

import WebSocket from "ws";
import { wsRawDataToUtf8, type WebSocketFactory } from "./providers-xai.js";
import type { LiveSttConnectParams, LiveSttSession } from "./types.js";

const DEFAULT_OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const OPENAI_PCM_RATE = 24_000;
const CONNECT_TIMEOUT_MS = 10_000;

/** Linearly resample signed 16-bit little-endian mono PCM between sample rates (e.g. 16 kHz -> 24 kHz). */
export function resamplePcm16Mono(input: Buffer, fromRate: number, toRate: number): Buffer {
  if (fromRate === toRate || input.length < 2) {
    return input;
  }
  const inSamples = Math.floor(input.length / 2);
  if (inSamples === 0) {
    return Buffer.alloc(0);
  }
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input.readInt16LE(Math.min(idx, inSamples - 1) * 2);
    const s1 = input.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(sample, i * 2);
  }
  return out;
}

export function buildOpenAiDictationSessionUpdate(params: {
  model: string;
  language?: string;
  prompt?: string;
}) {
  return {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: OPENAI_PCM_RATE },
          transcription: {
            model: params.model,
            ...(params.language?.trim() ? { language: params.language.trim() } : {}),
            ...(params.prompt?.trim() ? { prompt: params.prompt.trim() } : {}),
          },
          turn_detection: {
            type: "server_vad",
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 700,
          },
        },
      },
    },
  } as const;
}

export class OpenAiLiveSttSession implements LiveSttSession {
  private ws: WebSocket | null = null;
  private closed = false;
  private closingByClient = false;
  private pendingInterim = "";
  private completedItemIds = new Set<string>();

  constructor(
    private readonly params: LiveSttConnectParams,
    private readonly createSocket: WebSocketFactory = (url, opts) => new WebSocket(url, opts),
  ) {}

  async connect(): Promise<void> {
    const url = DEFAULT_OPENAI_REALTIME_URL;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.close();
        reject(new Error("OpenAI live transcription connection timed out"));
      }, CONNECT_TIMEOUT_MS);

      const ws = this.createSocket(url, {
        headers: {
          Authorization: `Bearer ${this.params.apiKey}`, // secret-scan-ok: runtime credential from provider connection
        },
      });
      this.ws = ws;

      ws.once("open", () => {
        if (settled) {
          return;
        }
        ws.send(
          JSON.stringify(
            buildOpenAiDictationSessionUpdate({
              model: this.params.model,
              language: this.params.language,
              prompt: this.params.context?.prompt,
            }),
          ),
        );
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      ws.on("message", (data) => {
        if (this.closed) {
          return;
        }
        try {
          const event = JSON.parse(wsRawDataToUtf8(data)) as {
            type?: string;
            item_id?: string;
            delta?: string;
            transcript?: string;
            error?: { message?: string; code?: string };
          };
          if (event.type === "conversation.item.input_audio_transcription.delta") {
            if (typeof event.delta === "string" && event.delta.length > 0) {
              this.pendingInterim += event.delta;
              const trimmed = this.pendingInterim.trim();
              if (trimmed) {
                this.params.callbacks.onInterim(trimmed);
              }
            }
          } else if (event.type === "conversation.item.input_audio_transcription.completed") {
            const itemId = typeof event.item_id === "string" ? event.item_id.trim() : "";
            if (itemId && this.completedItemIds.has(itemId)) {
              return;
            }
            if (itemId) {
              this.completedItemIds.add(itemId);
              if (this.completedItemIds.size > 128) {
                const oldest = this.completedItemIds.values().next().value;
                if (oldest) {
                  this.completedItemIds.delete(oldest);
                }
              }
            }
            const final = (typeof event.transcript === "string" ? event.transcript : this.pendingInterim).trim();
            this.pendingInterim = "";
            if (final) {
              this.params.callbacks.onFinal(final);
            }
          } else if (event.type === "conversation.item.input_audio_transcription.failed" || event.type === "error") {
            const msg = event.error?.message || "OpenAI transcription error";
            this.params.callbacks.onError({
              code: event.error?.code || "openai_stt_error",
              message: msg,
              fatal: event.type === "error",
            });
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });

      ws.once("error", (err) => {
        clearTimeout(timer);
        const message = err instanceof Error ? err.message : "OpenAI transcription socket error";
        if (!settled) {
          settled = true;
          reject(new Error(message));
          return;
        }
        if (!this.closingByClient) {
          this.params.callbacks.onError({ code: "openai_ws_error", message, fatal: true });
        }
      });

      ws.once("close", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error("OpenAI live transcription socket closed before opening"));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.flushPending();
          this.params.callbacks.onClose(this.closingByClient ? "stopped" : "upstream_closed");
        }
      });
    });
  }

  sendPcm16(pcm16: Buffer): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    const resampled = resamplePcm16Mono(pcm16, this.params.sampleRate, OPENAI_PCM_RATE);
    this.ws.send(
      JSON.stringify({
        type: "input_audio_buffer.append",
        audio: resampled.toString("base64"),
      }),
    );
  }

  commit(): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    } catch {
      // Ignore if socket closing.
    }
  }

  flushPending(): void {
    const pending = this.pendingInterim.trim();
    this.pendingInterim = "";
    if (pending) {
      this.params.callbacks.onFinal(pending);
    }
  }

  close(): void {
    this.closingByClient = true;
    this.closed = true;
    this.pendingInterim = "";
    this.completedItemIds.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, "done");
      } catch {
        // Ignore close errors.
      }
    }
  }
}
