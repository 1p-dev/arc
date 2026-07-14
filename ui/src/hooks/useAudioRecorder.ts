/**
 * Hook for recording audio via MediaRecorder with live waveform data.
 *
 * Exposes a three-phase lifecycle:
 *   idle -> warming (mic acquired, recorder starting) -> recording (capturing)
 *
 * The Composer uses `phase` to decide what UI to show.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AudioGapDetector } from "@/lib/audio-gap-detector";

export type RecorderPhase = "idle" | "warming" | "recording" | "sending";

export interface AudioRecorderState {
  /** Current lifecycle phase. */
  phase: RecorderPhase;
  /** Elapsed recording time in seconds (only meaningful when recording). */
  elapsed: number;
  /** Live waveform samples (0-255 range, ~64 bars). Updated at ~30fps. */
  waveform: Uint8Array | null;
  /** True when start() was called with a chunkMs — the recorder is emitting chunks continuously. */
  streaming: boolean;
}

export interface ChunkMeta {
  seq: number;
  isFinal: boolean;
}

export interface StartOptions {
  /** If set, the recorder emits audio chunks every chunkMs and invokes onChunk for each. */
  chunkMs?: number;
  /** Invoked for each chunk in streaming mode. seq starts at 0. isFinal=true on the last chunk from stop(). */
  onChunk?: (blob: Blob, meta: ChunkMeta) => void;
  /**
   * Optional peak-RMS gate (0..1, normalised analyser amplitude). When set in streaming mode,
   * chunks whose peak RMS never crossed this threshold are dropped (no onChunk call). Final
   * chunk from stop() is always delivered so the caller knows the stream ended.
   */
  vadThreshold?: number;
  /** Detect speech followed by a pause. The enabled callback may change whilst recording. */
  gapDetection?: {
    isEnabled: () => boolean;
    onGap: () => void;
    silenceMs?: number;
    minimumSpeechMs?: number;
    minimumRecordingMs?: number;
    minimumRms?: number;
  };
}

export interface AudioRecorderControls {
  /** Request microphone access and start recording. Pass chunkMs+onChunk for streaming mode. */
  start: (options?: StartOptions) => Promise<void>;
  /** Stop recording and return the audio blob (null in streaming mode — chunks were already delivered). */
  stop: () => Promise<Blob | null>;
  /** Cancel recording and discard audio. */
  cancel: () => void;
  /** Transition to the "sending" phase (shown while transcribing). */
  setSending: () => void;
  /** Transition back to idle (call after send completes or fails). */
  setIdle: () => void;
}

const WAVEFORM_BARS = 64;
const FPS = 30;
const MIN_DURATION_MS = 1000;

export function useAudioRecorder(): [AudioRecorderState, AudioRecorderControls] {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [waveform, setWaveform] = useState<Uint8Array | null>(null);
  const [streaming, setStreaming] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const startTimeRef = useRef(0);
  const resolveStopRef = useRef<((blob: Blob | null) => void) | null>(null);

  // Streaming-mode refs
  const streamingRef = useRef(false);
  const chunkMsRef = useRef(0);
  const onChunkRef = useRef<((blob: Blob, meta: ChunkMeta) => void) | null>(null);
  const seqRef = useRef(0);
  const mimeTypeRef = useRef("");
  const cycleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopRequestedRef = useRef(false);

  // VAD: number of analyser frames during the current chunk whose RMS exceeded threshold.
  // Requires a sustained run rather than a single peak so taps/clicks don't pass.
  const vadThresholdRef = useRef<number | null>(null);
  const chunkVoicedFramesRef = useRef(0);
  const VAD_MIN_VOICED_FRAMES = 6; // ~100ms at 60fps

  // One-shot gap detector. It observes every recording from the start so the
  // Auto control can be enabled midway through an utterance without losing the
  // speech that already happened.
  const gapDetectorRef = useRef<AudioGapDetector | null>(null);
  const gapEnabledRef = useRef<(() => boolean) | null>(null);
  const gapCallbackRef = useRef<(() => void) | null>(null);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      if (timerRef.current) clearInterval(timerRef.current);
      if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close();
    };
  }, []);

  // Smoothed waveform for slow decay effect
  const smoothedRef = useRef<Float32Array | null>(null);
  const DECAY = 0.85; // Higher = slower decay (0-1)

  const updateWaveform = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteTimeDomainData(data);
    // Downsample to WAVEFORM_BARS
    const step = Math.floor(data.length / WAVEFORM_BARS);

    if (!smoothedRef.current) {
      smoothedRef.current = new Float32Array(WAVEFORM_BARS).fill(128);
    }
    const smoothed = smoothedRef.current;
    const output = new Uint8Array(WAVEFORM_BARS);

    // Compute RMS over the full buffer (normalised 0..1) for VAD gating.
    // Count how many frames in the current chunk window exceeded the threshold.
    const vadThreshold = vadThresholdRef.current;
    const gapDetector = gapDetectorRef.current;
    if (vadThreshold !== null || gapDetector) {
      let sumSq = 0;
      for (let i = 0; i < data.length; i++) {
        const norm = (data[i] - 128) / 128;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / data.length);
      if (vadThreshold !== null && rms >= vadThreshold) chunkVoicedFramesRef.current++;
      if (gapDetector?.push(rms, Date.now(), gapEnabledRef.current?.() ?? false)) {
        gapCallbackRef.current?.();
      }
    }

    for (let i = 0; i < WAVEFORM_BARS; i++) {
      const raw = data[i * step];
      // The amplitude (distance from centre) decays slowly
      const rawAmp = Math.abs(raw - 128);
      const prevAmp = Math.abs(smoothed[i] - 128);
      // If new amplitude is higher, snap to it; if lower, decay slowly
      const amp = rawAmp >= prevAmp ? rawAmp : prevAmp * DECAY;
      // Reconstruct the value around 128
      const sign = raw >= 128 ? 1 : -1;
      smoothed[i] = 128 + sign * amp;
      output[i] = Math.round(smoothed[i]);
    }

    setWaveform(output);
    if (analyserRef.current === analyser) {
      rafRef.current = requestAnimationFrame(updateWaveform);
    }
  }, []);

  const scheduleNextCycle = useCallback(() => {
    if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
    cycleTimerRef.current = setTimeout(() => {
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== "recording") return;
      if (stopRequestedRef.current) return;
      try { recorder.stop(); } catch { /* ignore */ }
    }, chunkMsRef.current);
  }, []);

  /**
   * Build a MediaRecorder bound to the current stream. In streaming mode,
   * onstop emits the chunk via onChunk and immediately spins up the next
   * recorder unless a stop was requested.
   */
  const buildRecorder = useCallback((mimeType: string): MediaRecorder => {
    const stream = streamRef.current;
    if (!stream) throw new Error("buildRecorder called without an active stream");

    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    chunksRef.current = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mimeType });
      chunksRef.current = [];

      if (streamingRef.current) {
        const isFinal = stopRequestedRef.current;
        const seq = seqRef.current++;
        // VAD gate: drop chunks unless we saw at least N consecutive-ish frames above
        // the threshold (filters single spikes from taps/clicks/breath). The final
        // chunk is always delivered so the caller knows the stream ended cleanly.
        const threshold = vadThresholdRef.current;
        const voicedFrames = chunkVoicedFramesRef.current;
        chunkVoicedFramesRef.current = 0; // reset for next chunk window
        const passesVad = threshold === null || isFinal || voicedFrames >= VAD_MIN_VOICED_FRAMES;
        if (blob.size > 0 && passesVad) {
          onChunkRef.current?.(blob, { seq, isFinal });
        }
        if (isFinal) {
          // Last chunk delivered — let stop()'s resolver finish.
          resolveStopRef.current?.(null);
          resolveStopRef.current = null;
        } else {
          // Spin up the next chunk recorder on the same stream.
          try {
            const next = buildRecorder(mimeType);
            mediaRecorderRef.current = next;
            next.onstart = () => scheduleNextCycle();
            next.start();
          } catch {
            // Stream likely ended; fall through.
          }
        }
      } else {
        resolveStopRef.current?.(blob);
        resolveStopRef.current = null;
      }
    };

    return recorder;
  }, [scheduleNextCycle]);

  const start = useCallback(async (options?: StartOptions) => {
    setPhase("warming");

    const useStreaming = !!(options?.chunkMs && options.chunkMs > 0 && options.onChunk);
    streamingRef.current = useStreaming;
    chunkMsRef.current = options?.chunkMs ?? 0;
    onChunkRef.current = options?.onChunk ?? null;
    seqRef.current = 0;
    stopRequestedRef.current = false;
    vadThresholdRef.current = useStreaming && typeof options?.vadThreshold === "number" && options.vadThreshold > 0
      ? options.vadThreshold
      : null;
    chunkVoicedFramesRef.current = 0;
    gapDetectorRef.current = options?.gapDetection
      ? new AudioGapDetector({
          silenceMs: options.gapDetection.silenceMs,
          minimumSpeechMs: options.gapDetection.minimumSpeechMs,
          minimumRecordingMs: options.gapDetection.minimumRecordingMs,
          minimumRms: options.gapDetection.minimumRms,
        })
      : null;
    gapEnabledRef.current = options?.gapDetection?.isEnabled ?? null;
    gapCallbackRef.current = options?.gapDetection?.onGap ?? null;
    setStreaming(useStreaming);

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;

    // Set up analyser for live waveform
    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    // 2048 covers ~21ms of audio per RAF frame (vs 2.7ms at fftSize=256), which
    // is required for the VAD RMS to actually reflect what the mic is hearing.
    analyser.fftSize = 2048;
    source.connect(analyser);
    analyserRef.current = analyser;

    // MediaRecorder -- Safari only supports audio/mp4
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    ) ?? "";
    mimeTypeRef.current = mimeType;
    const recorder = buildRecorder(mimeType);
    mediaRecorderRef.current = recorder;

    // Wait for the recorder to actually start capturing before transitioning
    await new Promise<void>((resolve) => {
      recorder.onstart = () => {
        if (useStreaming) scheduleNextCycle();
        resolve();
      };
      // In one-shot mode keep the existing 1s timeslice for buffering.
      recorder.start(useStreaming ? undefined : 1000);
    });

    startTimeRef.current = Date.now();
    setPhase("recording");
    setElapsed(0);

    // Start waveform animation
    rafRef.current = requestAnimationFrame(updateWaveform);

    // Start elapsed timer
    timerRef.current = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000));
    }, 1000 / FPS);
  }, [updateWaveform, buildRecorder, scheduleNextCycle]);

  const cleanup = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
    if (cycleTimerRef.current) {
      clearTimeout(cycleTimerRef.current);
      cycleTimerRef.current = undefined;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close();
    audioCtxRef.current = null;
    analyserRef.current = null;
    smoothedRef.current = null;
    streamingRef.current = false;
    onChunkRef.current = null;
    gapDetectorRef.current = null;
    gapEnabledRef.current = null;
    gapCallbackRef.current = null;
    setStreaming(false);
    setPhase("idle");
    setElapsed(0);
    setWaveform(null);
  }, []);

  const stop = useCallback(async (): Promise<Blob | null> => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording") {
      cleanup();
      return null;
    }

    // In streaming mode there is no minimum -- stop emits the final chunk and resolves null.
    // In one-shot mode enforce a minimum so accidental taps don't ship empty audio.
    if (!streamingRef.current) {
      const duration = Date.now() - startTimeRef.current;
      if (duration < MIN_DURATION_MS) {
        cleanup();
        return null;
      }
    }

    stopRequestedRef.current = true;
    if (cycleTimerRef.current) {
      clearTimeout(cycleTimerRef.current);
      cycleTimerRef.current = undefined;
    }

    const wasStreaming = streamingRef.current;
    return new Promise<Blob | null>((resolve) => {
      resolveStopRef.current = (blob) => {
        // Stop media. In one-shot mode keep phase as "recording" so the caller can
        // transition to "sending" while the blob is uploaded. In streaming mode the
        // chunks were already shipped, so go straight to idle.
        cancelAnimationFrame(rafRef.current);
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = undefined;
        }
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        audioCtxRef.current?.close();
        audioCtxRef.current = null;
        analyserRef.current = null;
        smoothedRef.current = null;
        streamingRef.current = false;
        onChunkRef.current = null;
        vadThresholdRef.current = null;
        chunkVoicedFramesRef.current = 0;
        gapDetectorRef.current = null;
        gapEnabledRef.current = null;
        gapCallbackRef.current = null;
        setStreaming(false);
        setWaveform(null);
        if (wasStreaming) {
          setPhase("idle");
          setElapsed(0);
        }
        resolve(blob);
      };
      // Request any buffered data before stopping
      try { recorder.requestData(); } catch { /* not all browsers support this */ }
      recorder.stop();
    });
  }, [cleanup]);

  const cancel = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    stopRequestedRef.current = true;
    if (recorder && recorder.state === "recording") {
      // Clear the onstop handler so it doesn't resolve or emit a final chunk
      recorder.onstop = null;
      recorder.stop();
    }
    resolveStopRef.current = null;
    chunksRef.current = [];
    cleanup();
  }, [cleanup]);

  const setSending = useCallback(() => setPhase("sending"), []);
  const setIdle = useCallback(() => {
    setPhase("idle");
    setElapsed(0);
  }, []);

  const state: AudioRecorderState = { phase, elapsed, waveform, streaming };
  const controls: AudioRecorderControls = { start, stop, cancel, setSending, setIdle };

  return [state, controls];
}
