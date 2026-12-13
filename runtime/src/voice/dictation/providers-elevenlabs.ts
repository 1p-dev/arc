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
/** Fallback readiness window after WS `open` if an upstream proxy does not emit `session_started`. */
export const ELEVENLABS_READY_FALLBACK_MS = 500;
/** Minimum spacing between `input_audio_chunk` frames when draining buffered audio (avoids send-rate disconnects). */
export const ELEVENLABS_MIN_SEND_INTERVAL_MS = 40;
/** Maximum audio duration coalesced into one `input_audio_chunk` frame while draining queued audio. */
export const ELEVENLABS_MAX_COALESCED_MS = 250;
/** Maximum buffered outbound audio while waiting on readiness/pacing (drops oldest beyond cap, never newest). */
export const ELEVENLABS_MAX_PENDING_MS = 10_000;

export function buildElevenLabsSttUrl(params: { baseUrl?: string; model: string; language?: string }): string {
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
  private sessionReady = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSendAtMs = 0;
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private pendingCommit = false;
  private lastEventWasPlainCommitted = false;
  private lastCommittedText = "";

  constructor(
    private readonly params: LiveSttConnectParams,
    private readonly createSocket: WebSocketFactory = (url, opts) => new WebSocket(url, opts),
  ) {}

  private maxPendingBytes(): number {
    const raw = Math.round((this.params.sampleRate * 2 * ELEVENLABS_MAX_PENDING_MS) / 1000);
    return Math.max(2, raw - (raw % 2));
  }

  private maxCoalescedBytes(): number {
    const raw = Math.round((this.params.sampleRate * 2 * ELEVENLABS_MAX_COALESCED_MS) / 1000);
    return Math.max(2, raw - (raw % 2));
  }

  private clearOutboundQueue(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.paceTimer) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    this.pendingChunks.length = 0;
    this.pendingBytes = 0;
    this.pendingCommit = false;
  }

  private markSessionReady(): void {
    if (this.closed || this.sessionReady) {
      return;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.sessionReady = true;
    this.drainOutbound();
  }

  private takeCoalescedChunk(): Buffer | null {
    if (this.pendingChunks.length === 0) {
      return null;
    }
    const cap = this.maxCoalescedBytes();
    const taken: Buffer[] = [];
    let bytes = 0;
    while (this.pendingChunks.length > 0 && bytes < cap) {
      const head = this.pendingChunks[0];
      const remaining = cap - bytes;
      if (head.length <= remaining) {
        this.pendingChunks.shift();
        taken.push(head);
        bytes += head.length;
        this.pendingBytes -= head.length;
      } else if (bytes === 0) {
        // Single queued chunk exceeds coalesce cap: split cleanly on a 2-byte PCM16 sample boundary.
        const sliceLen = Math.max(2, remaining - (remaining % 2));
        taken.push(head.subarray(0, sliceLen));
        this.pendingChunks[0] = head.subarray(sliceLen);
        bytes += sliceLen;
        this.pendingBytes -= sliceLen;
      } else {
        break;
      }
    }
    if (taken.length === 0) {
      return null;
    }
    return taken.length === 1 ? taken[0] : Buffer.concat(taken, bytes);
  }

  private sendAudioChunkNow(pcm16: Buffer): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.lastSendAtMs = Date.now();
    this.ws.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: pcm16.toString("base64"),
        sample_rate: this.params.sampleRate,
        commit: false,
      }),
    );
  }

  private sendCommitNow(): void {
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

  private drainOutbound(): void {
    if (this.closed || !this.sessionReady || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.paceTimer) {
      return;
    }
    if (this.pendingBytes === 0) {
      if (this.pendingCommit) {
        this.pendingCommit = false;
        this.sendCommitNow();
      }
      return;
    }
    const elapsed = this.lastSendAtMs > 0 ? Date.now() - this.lastSendAtMs : ELEVENLABS_MIN_SEND_INTERVAL_MS;
    if (elapsed < ELEVENLABS_MIN_SEND_INTERVAL_MS) {
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        this.drainOutbound();
      }, ELEVENLABS_MIN_SEND_INTERVAL_MS - elapsed);
      this.paceTimer.unref?.();
      return;
    }
    const chunk = this.takeCoalescedChunk();
    if (chunk && chunk.length > 0) {
      this.sendAudioChunkNow(chunk);
    }
    if (this.pendingBytes > 0) {
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        this.drainOutbound();
      }, ELEVENLABS_MIN_SEND_INTERVAL_MS);
      this.paceTimer.unref?.();
      return;
    }
    if (this.pendingCommit) {
      this.pendingCommit = false;
      this.sendCommitNow();
    }
  }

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
        this.readyTimer = setTimeout(() => {
          this.readyTimer = null;
          this.markSessionReady();
        }, ELEVENLABS_READY_FALLBACK_MS);
        this.readyTimer.unref?.();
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
          if (msg.message_type === "session_started") {
            this.markSessionReady();
          } else if (msg.message_type === "partial_transcript") {
            this.markSessionReady();
            this.lastEventWasPlainCommitted = false;
            this.lastCommittedText = "";
            const text = (msg.text ?? "").trim();
            if (text) {
              this.params.callbacks.onInterim(text);
            }
          } else if (msg.message_type === "committed_transcript") {
            this.markSessionReady();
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
            this.markSessionReady();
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
            const fatal = msg.message_type === "auth_error" || msg.message_type === "quota_exceeded";
            if (fatal) {
              this.clearOutboundQueue();
            }
            this.params.callbacks.onError({
              code: msg.message_type,
              message: msg.error || msg.message || "ElevenLabs transcription error",
              fatal,
            });
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });

      ws.once("error", (err) => {
        clearTimeout(timer);
        this.clearOutboundQueue();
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
        this.clearOutboundQueue();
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
    if (this.closed || pcm16.length === 0 || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.pendingChunks.push(pcm16);
    this.pendingBytes += pcm16.length;
    const maxBytes = this.maxPendingBytes();
    while (this.pendingBytes > maxBytes && this.pendingChunks.length > 1) {
      const dropped = this.pendingChunks.shift();
      this.pendingBytes -= dropped?.length ?? 0;
    }
    if (this.pendingBytes > maxBytes && this.pendingChunks.length === 1) {
      const only = this.pendingChunks[0];
      const sliced = only.subarray(only.length - maxBytes);
      this.pendingChunks[0] = sliced;
      this.pendingBytes = sliced.length;
    }
    this.drainOutbound();
  }

  commit(): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.pendingCommit = true;
    this.drainOutbound();
  }

  close(): void {
    this.closingByClient = true;
    this.closed = true;
    this.clearOutboundQueue();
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
