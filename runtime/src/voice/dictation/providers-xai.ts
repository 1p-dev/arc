/**
 * xAI Grok streaming STT adapter (`wss://api.x.ai/v1/stt`, `grok-voice-transcribe-2.0`).
 *
 * Accepts raw binary 16 kHz mono PCM16 frames and emits interim and final
 * transcripts as JSON messages. Leaves the `keyterm` query parameter seam ready
 * for future vocabulary seeding (up to 100 terms x 50 chars, no surcharge).
 */

import WebSocket from "ws";
import type { LiveSttConnectParams, LiveSttSession } from "./types.js";

const DEFAULT_XAI_STT_WS_URL = "wss://api.x.ai/v1/stt";
const CONNECT_TIMEOUT_MS = 10_000;
const TRAILING_SEGMENT_DEDUP_WINDOW_MS = 1_000;

export type WebSocketFactory = (url: string, options: { headers: Record<string, string> }) => WebSocket;

export function wsRawDataToUtf8(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export function buildXaiSttUrl(params: {
  baseUrl?: string;
  model: string;
  sampleRate: number;
  language?: string;
  keyterms?: readonly string[];
}): string {
  const base = params.baseUrl?.trim()
    ? params.baseUrl
        .trim()
        .replace(/^https:\/\//i, "wss://")
        .replace(/^http:\/\//i, "ws://")
        .replace(/\/+$/, "")
        .replace(/\/v1$/i, "")
    : DEFAULT_XAI_STT_WS_URL;
  const url = new URL(base.endsWith("/stt") ? base : `${base}/v1/stt`);
  url.searchParams.set("model", params.model);
  url.searchParams.set("encoding", "pcm");
  url.searchParams.set("sample_rate", String(params.sampleRate));
  url.searchParams.set("interim_results", "true");
  url.searchParams.set("endpointing", "800");
  if (params.language?.trim()) {
    url.searchParams.set("language", params.language.trim());
  }
  if (params.keyterms && params.keyterms.length > 0) {
    for (const term of params.keyterms) {
      const cleaned = term.trim();
      if (cleaned) {
        url.searchParams.append("keyterm", cleaned);
      }
    }
  }
  return url.toString();
}

function normalizeWordsForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isWordBoundarySuffix(haystackNorm: string, needleNorm: string): boolean {
  if (!haystackNorm || !needleNorm) {
    return false;
  }
  return haystackNorm === needleNorm || haystackNorm.endsWith(` ${needleNorm}`);
}

function isWordBoundaryPrefix(haystackNorm: string, needleNorm: string): boolean {
  if (!haystackNorm || !needleNorm) {
    return false;
  }
  return haystackNorm === needleNorm || haystackNorm.startsWith(`${needleNorm} `);
}

export function parseXaiSttMessage(
  raw: Record<string, unknown>,
):
  | { kind: "interim" | "segment_final" | "utterance_final"; text: string }
  | { kind: "error"; message: string }
  | null {
  if (typeof raw.error === "string" && raw.error.trim()) {
    return { kind: "error", message: raw.error.trim() };
  }
  if (raw.error && typeof raw.error === "object") {
    const errMsg = (raw.error as { message?: unknown }).message;
    if (typeof errMsg === "string" && errMsg.trim()) {
      return { kind: "error", message: errMsg.trim() };
    }
  }
  if (raw.type === "error") {
    const msg = typeof raw.message === "string" ? raw.message : "xAI transcription error";
    return { kind: "error", message: msg };
  }

  // Handle xAI streaming transcript payload shapes:
  // 1) { data: { type: "speech_recognized", data: { transcript, is_final, speech_final } } }
  // 2) { type: "transcript" | "Results", transcript | text, is_final | final, speech_final }
  // 3) Deepgram-like { channel: { alternatives: [{ transcript }] }, is_final, speech_final }
  const inner =
    raw.data && typeof raw.data === "object"
      ? ((raw.data as { data?: unknown }).data && typeof (raw.data as { data?: unknown }).data === "object"
          ? ((raw.data as { data: Record<string, unknown> }).data)
          : (raw.data as Record<string, unknown>))
      : raw;

  let text = "";
  if (typeof inner.transcript === "string") {
    text = inner.transcript;
  } else if (typeof inner.text === "string") {
    text = inner.text;
  } else if (inner.channel && typeof inner.channel === "object") {
    const alts = (inner.channel as { alternatives?: unknown }).alternatives;
    if (Array.isArray(alts) && alts[0] && typeof alts[0] === "object") {
      const altText = (alts[0] as { transcript?: unknown }).transcript;
      if (typeof altText === "string") {
        text = altText;
      }
    }
  }

  const trimmed = text.trim();
  const isSpeechFinal =
    inner.speech_final === true ||
    raw.speech_final === true ||
    raw.type === "utterance_end" ||
    raw.type === "speech_final" ||
    raw.type === "committed_transcript";

  if (isSpeechFinal) {
    // Preserve empty speech_final as an utterance boundary so pending segment_finals flush.
    return { kind: "utterance_final", text: trimmed };
  }

  if (!trimmed) {
    return null;
  }

  const isSegmentFinal =
    inner.is_final === true ||
    inner.final === true ||
    raw.is_final === true ||
    raw.final === true ||
    raw.type === "final";

  return { kind: isSegmentFinal ? "segment_final" : "interim", text: trimmed };
}

export class XaiLiveSttSession implements LiveSttSession {
  private ws: WebSocket | null = null;
  private closed = false;
  private closingByClient = false;
  private committing = false;
  /** Locked per-segment finals (`is_final: true, speech_final: false`) awaiting the utterance final. */
  private utteranceSegments: string[] = [];
  /** Normalized text and timestamp of the last emitted utterance final (drops same-ms trailing duplicate segments). */
  private lastUtteranceFinalNorm = "";
  private lastUtteranceFinalAtMs = 0;

  constructor(
    private readonly params: LiveSttConnectParams,
    private readonly createSocket: WebSocketFactory = (url, opts) => new WebSocket(url, opts),
  ) {}

  async connect(): Promise<void> {
    const url = buildXaiSttUrl({
      baseUrl: this.params.baseUrl,
      model: this.params.model,
      sampleRate: this.params.sampleRate,
      language: this.params.language,
      keyterms: this.params.context?.keyterms,
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.close();
        reject(new Error("xAI live transcription connection timed out"));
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
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      ws.on("message", (data) => {
        if (this.closed) {
          return;
        }
        try {
          const parsed = JSON.parse(wsRawDataToUtf8(data)) as Record<string, unknown>;
          const evt = parseXaiSttMessage(parsed);
          if (!evt) {
            return;
          }
          if (evt.kind === "error") {
            this.params.callbacks.onError({ code: "xai_stt_error", message: evt.message, fatal: false });
          } else if (evt.kind === "utterance_final") {
            const finalText = evt.text || this.utteranceSegments.join(" ").trim();
            this.utteranceSegments = [];
            if (finalText) {
              this.lastUtteranceFinalNorm = normalizeWordsForDedup(finalText);
              this.lastUtteranceFinalAtMs = Date.now();
              this.params.callbacks.onFinal(finalText);
            }
          } else if (evt.kind === "segment_final") {
            const normSeg = normalizeWordsForDedup(evt.text);
            const withinTrailingWindow =
              this.lastUtteranceFinalAtMs > 0 &&
              Date.now() - this.lastUtteranceFinalAtMs <= TRAILING_SEGMENT_DEDUP_WINDOW_MS;
            // Drop a trailing segment final already included at a word boundary at the end of the
            // just-emitted utterance final (seen in live xAI takes where both arrive within the same ms).
            if (
              this.utteranceSegments.length === 0 &&
              withinTrailingWindow &&
              isWordBoundarySuffix(this.lastUtteranceFinalNorm, normSeg)
            ) {
              this.lastUtteranceFinalNorm = "";
              this.lastUtteranceFinalAtMs = 0;
              return;
            }
            this.lastUtteranceFinalNorm = "";
            this.lastUtteranceFinalAtMs = 0;
            const prevJoined = this.utteranceSegments.join(" ");
            const prevNorm = normalizeWordsForDedup(prevJoined);
            if (isWordBoundaryPrefix(normSeg, prevNorm)) {
              this.utteranceSegments = [evt.text];
            } else {
              this.utteranceSegments.push(evt.text);
            }
            this.params.callbacks.onInterim(this.utteranceSegments.join(" "));
          } else {
            // Any interim starts/continues active speech, so never suppress a later segment_final against the prior utterance.
            this.lastUtteranceFinalNorm = "";
            this.lastUtteranceFinalAtMs = 0;
            const normInterim = normalizeWordsForDedup(evt.text);
            const prevJoined = this.utteranceSegments.join(" ");
            const prevNorm = normalizeWordsForDedup(prevJoined);
            const combined =
              prevJoined && !isWordBoundaryPrefix(normInterim, prevNorm)
                ? `${prevJoined} ${evt.text}`
                : evt.text;
            this.params.callbacks.onInterim(combined);
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });

      ws.once("error", (err) => {
        clearTimeout(timer);
        const message = err instanceof Error ? err.message : "xAI transcription socket error";
        if (!settled) {
          settled = true;
          reject(new Error(message));
          return;
        }
        if (!this.closingByClient) {
          this.params.callbacks.onError({ code: "xai_ws_error", message, fatal: true });
        }
      });

      ws.once("close", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error("xAI live transcription socket closed before opening"));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.flushPending();
          this.params.callbacks.onClose(this.closingByClient || this.committing ? "stopped" : "upstream_closed");
        }
      });
    });
  }

  sendPcm16(pcm16: Buffer): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(pcm16);
  }

  commit(): void {
    this.committing = true;
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.ws.send(JSON.stringify({ type: "audio.done" }));
    } catch {
      // Ignore if socket already closing.
    }
  }

  flushPending(): void {
    if (this.utteranceSegments.length > 0) {
      const pending = this.utteranceSegments.join(" ").trim();
      this.utteranceSegments = [];
      if (pending) {
        this.params.callbacks.onFinal(pending);
      }
    }
  }

  close(): void {
    this.closingByClient = true;
    this.closed = true;
    this.utteranceSegments = [];
    this.lastUtteranceFinalNorm = "";
    this.lastUtteranceFinalAtMs = 0;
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
