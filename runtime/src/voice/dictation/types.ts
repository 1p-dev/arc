/**
 * Shared types, limits, and constants for live composer dictation.
 *
 * Dictation streams short-lived audio over the operator's existing gateway
 * WebSocket to a live STT provider from the Listening on calls order, or
 * falls back to the recording file-transcription chain in 3.5-second chunks
 * on installations without a live transcriber. No audio is persisted.
 */

export const VOICE_DICTATION_EVENT = "voice.dictation.event" as const;

/** Stop and close an upstream live STT socket after 30 s with no audio frames. */
export const DICTATION_IDLE_TIMEOUT_MS = 30_000;

/** Hard cap on a single dictation take so a forgotten open mic cannot run up spend. */
export const DICTATION_MAX_DURATION_MS = 5 * 60_000;

/** Default chunk window when falling back to file-based transcription. */
export const DICTATION_CHUNK_FALLBACK_MS = 3_500;

/** Maximum time to wait for a trailing final transcript when the user taps Stop. */
export const DICTATION_STOP_FLUSH_TIMEOUT_MS = 1_500;

/**
 * Live audio kept since the last final, so a take that moves to the next live
 * transcriber (T-1207: the first one's account failed) replays what it had not
 * yet transcribed. Older audio is dropped first; at 16 kHz PCM16 this is about 960 KB.
 */
export const DICTATION_REPLAY_MAX_MS = 30_000;

/** Boundary limits for incoming RPC payloads. */
export const DICTATION_MAX_LIVE_FRAME_BYTES = 128 * 1024;
export const DICTATION_MAX_CHUNK_BYTES = 6 * 1024 * 1024;
export const DICTATION_MAX_CONTEXT_PROMPT_CHARS = 1_000;
export const DICTATION_MAX_CONTEXT_KEYTERMS = 100;
export const DICTATION_MAX_CONTEXT_KEYTERM_CHARS = 50;

/**
 * Future vocabulary/context seeding seam (D-1206, Frank 6 Dec 2026 19:38).
 * Not populated in this round; threaded through start -> adapters so a later
 * round can supply project/agent/contact terms without protocol rework.
 */
export interface DictationContext {
  /** Free-form domain/spelling hint (OpenAI prompt, Whisper fallback prompt). */
  prompt?: string;
  /** Fixed proper nouns / jargon / acronyms (xAI keyterm, ElevenLabs keyterms). */
  keyterms?: readonly string[];
}

export type DictationMode = "live" | "chunked";

export type DictationCloseReason = "stopped" | "cancelled" | "idle_timeout" | "max_duration" | "upstream_closed";

export type DictationEventPayload =
  | { dictationId: string; kind: "interim"; text: string }
  | { dictationId: string; kind: "final"; text: string }
  | { dictationId: string; kind: "error"; code: string; message: string; fatal: boolean }
  | { dictationId: string; kind: "closed"; reason: DictationCloseReason }
  /** The take moved to another live transcriber; `message` says plainly why. */
  | {
      dictationId: string;
      kind: "provider_changed";
      provider: string;
      providerName: string;
      model: string;
      message: string;
    };

export interface DictationStartResponse {
  dictationId: string;
  mode: DictationMode;
  provider: string;
  providerName: string;
  model: string;
  language?: string;
  chunkMs?: number;
  maxDurationMs: number;
}

export interface LiveSttCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (error: { code: string; message: string; fatal: boolean }) => void;
  onClose: (reason: "upstream_closed" | "stopped") => void;
}

export interface LiveSttSession {
  connect(): Promise<void>;
  sendPcm16(pcm16: Buffer): void;
  commit(): void;
  /** Flush any held segment/interim text via onFinal before closing (skipped on cancel). */
  flushPending?(): void;
  close(): void;
}

export interface LiveSttConnectParams {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  sampleRate: number;
  language?: string;
  context?: DictationContext;
  callbacks: LiveSttCallbacks;
}
