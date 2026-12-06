/**
 * ElevenLabs Scribe v2 Realtime STT adapter (`wss://api.elevenlabs.io/v1/speech-to-text/realtime`).
 *
 * Streams base64 16 kHz mono PCM16 chunks in `input_audio_chunk` frames (never
 * per-quantum 8 ms frames, which ElevenLabs terminates for send-rate limits).
 * Maps `partial_transcript` -> interim and `committed_transcript` -> final.
 * Leaves the `keyterms` seam ready (not sent when empty, avoiding the ~20% add-on).
 */

import WebSocket from "ws";
import { wsRawDataToUtf8, type WebSocketFactory } from "./providers-xai.js";
import type { LiveSttConnectParams, LiveSttSession } from "./types.js";

const DEFAULT_ELEVENLABS_HOST = "wss://api.elevenlabs.io";
const CONNECT_TIMEOUT_MS = 10_000;

export function buildElevenLabsSttUrl(params: {
  baseUrl?: string;
  model: string;
  language?: string;
}): string {
  const host = params.baseUrl?.trim()
    ? params.baseUrl
        .trim()
        .replace(/^https:\/\//i, "wss://")
        .replace(/^http:\/\//i, "ws://")
        .replace(/\/+$/, "")
        .replace(/\/v1$/i, "")
    : DEFAULT_ELEVENLABS_HOST;
  const url = new URL(`${host}/v1/speech-to-text/realtime`);
  url.searchParams.set("model_id", params.model);
  url.searchParams.set("audio_format", "pcm_16000");
  url.searchParams.set("commit_strategy", "vad");
  url.searchParams.set("vad_silence_threshold_secs", "0.8");
  url.searchParams.set("tag_audio_events", "false");
  if (params.language?.trim()) {
    url.searchParams.set("language_code", params.language.trim());
  }
  return url.toString();
}

export class ElevenLabsLiveSttSession implements LiveSttSession {
  private ws: WebSocket | null = null;
  private closed = false;
  private closingByClient = false;
  private lastEventWasPlainCommitted = false;
  private lastCommittedText = "";

  constructor(
    private readonly params: LiveSttConnectParams,
    private readonly createSocket: WebSocketFactory = (url, opts) => new WebSocket(url, opts),
  ) {}

  async connect(): Promise<void> {
    const url = buildElevenLabsSttUrl({
      baseUrl: this.params.baseUrl,
      model: this.params.model,
      language: this.params.language,
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.close();
        reject(new Error("ElevenLabs live transcription connection timed out"));
      }, CONNECT_TIMEOUT_MS);

      const ws = this.createSocket(url, {
        headers: {
          "xi-api-key": this.params.apiKey, // secret-scan-ok: runtime credential from provider connection
        },
      });
      this.ws = ws;

      ws.once("open", () => {
        if (settled) {
          return;
        }
        // Keyterms seam: only sent when explicitly supplied (avoids the ~20% keyterm surcharge).
        const keyterms = this.params.context?.keyterms?.map((t) => t.trim()).filter(Boolean);
        if (keyterms && keyterms.length > 0) {
          ws.send(JSON.stringify({ message_type: "update_keyterms", keyterms }));
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      ws.on("message", (data) => {
        if (this.closed) {
          return;
        }
        try {
          const msg = JSON.parse(wsRawDataToUtf8(data)) as {
            message_type?: string;
            text?: string;
            error?: string;
            message?: string;
          };
          if (msg.message_type === "partial_transcript") {
            this.lastEventWasPlainCommitted = false;
            this.lastCommittedText = "";
            const text = (msg.text ?? "").trim();
            if (text) {
              this.params.callbacks.onInterim(text);
            }
          } else if (msg.message_type === "committed_transcript") {
            const text = (msg.text ?? "").trim();
            if (text) {
              this.lastEventWasPlainCommitted = true;
              this.lastCommittedText = text;
              this.params.callbacks.onFinal(text);
            } else {
              this.lastEventWasPlainCommitted = false;
              this.lastCommittedText = "";
            }
          } else if (msg.message_type === "committed_transcript_with_timestamps") {
            const text = (msg.text ?? "").trim();
            const isDuplicateOfPrevious = this.lastEventWasPlainCommitted && text === this.lastCommittedText;
            this.lastEventWasPlainCommitted = false;
            this.lastCommittedText = "";
            // Only drop a committed_transcript_with_timestamps that directly follows an identical committed_transcript.
            if (text && !isDuplicateOfPrevious) {
              this.params.callbacks.onFinal(text);
            }
          } else if (
            msg.message_type === "error" ||
            msg.message_type === "auth_error" ||
            msg.message_type === "quota_exceeded" ||
            msg.message_type === "rate_limited"
          ) {
            this.lastEventWasPlainCommitted = false;
            this.lastCommittedText = "";
            this.params.callbacks.onError({
              code: msg.message_type,
              message: msg.error || msg.message || "ElevenLabs transcription error",
              fatal: msg.message_type === "auth_error" || msg.message_type === "quota_exceeded",
            });
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });

      ws.once("error", (err) => {
        clearTimeout(timer);
        const message = err instanceof Error ? err.message : "ElevenLabs transcription socket error";
        if (!settled) {
          settled = true;
          reject(new Error(message));
          return;
        }
        if (!this.closingByClient) {
          this.params.callbacks.onError({ code: "elevenlabs_ws_error", message, fatal: true });
        }
      });

      ws.once("close", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error("ElevenLabs live transcription socket closed before opening"));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.params.callbacks.onClose(this.closingByClient ? "stopped" : "upstream_closed");
        }
      });
    });
  }

  sendPcm16(pcm16: Buffer): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: pcm16.toString("base64"),
        sample_rate: this.params.sampleRate,
        commit: false,
      }),
    );
  }

  commit(): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.ws.send(
        JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: "",
          sample_rate: this.params.sampleRate,
          commit: true,
        }),
      );
    } catch {
      // Ignore if socket closing.
    }
  }

  close(): void {
    this.closingByClient = true;
    this.closed = true;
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
