/**
 * Hook for recording audio via MediaRecorder with live waveform data.
 *
 * Exposes a recording lifecycle:
 *   idle -> warming -> listening -> recording <-> paused -> sending -> waiting
 *
 * The Composer uses `phase` to decide what UI to show.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AudioGapDetector,
  DEFAULT_MINIMUM_SPEECH_MS,
} from "@/lib/audio-gap-detector";

export type RecorderPhase =
  | "idle"
  | "warming"
  | "listening"
  | "recording"
  | "paused"
  | "sending"
  | "waiting";

export interface AudioRecorderState {
  /** Current lifecycle phase. */
  phase: RecorderPhase;
  /** Captured duration in seconds, excluding time spent paused. */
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
  /** Preferred microphone device. The browser falls back to its default if unavailable. */
  deviceId?: string;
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
    /** Read dynamically so sensitivity changes apply during the current recording. */
    getSilenceMs?: () => number;
    silenceMs?: number;
    minimumSpeechMs?: number;
    minimumRecordingMs?: number;
    minimumRms?: number;
  };
  /** Arm the microphone now, then begin capture only after sustained speech. */
  startOnSpeech?: {
    /** Audio retained before speech begins, so the first syllable is preserved. */
    preRollMs?: number;
  };
}

export interface AudioRecorderControls {
  /** Request microphone access and start recording. Pass chunkMs+onChunk for streaming mode. */
  start: (options?: StartOptions) => Promise<void>;
  /** Stop recording and return the audio blob (null in streaming mode — chunks were already delivered). */
  stop: () => Promise<Blob | null>;
  /** Pause capture without discarding buffered audio. */
  pause: () => void;
  /** Resume a paused capture. */
  resume: () => void;
  /** Cancel recording and discard audio. */
  cancel: () => void;
  /** Transition to the "sending" phase (shown while transcribing). */
  setSending: () => void;
  /** Stay open without capturing while the assistant turn is in progress. */
  setWaiting: () => void;
  /** Transition back to idle (call after send completes or fails). */
  setIdle: () => void;
}

const WAVEFORM_BARS = 64;
const FPS = 30;
const MIN_DURATION_MS = 1000;
const DEFAULT_SPEECH_PRE_ROLL_MS = 500;
// Chrome writes a bogus 1 ms WebM duration when a recorder is stopped without
// periodic data flushes. Provider APIs then reject valid multi-second audio.
const RECORDER_DATA_TIMESLICE_MS = 1000;

function disconnectAudioNode(node: AudioNode | null, destination?: AudioNode): boolean {
  if (!node || typeof node.disconnect !== "function") return false;
  try {
    if (destination) node.disconnect(destination);
    else node.disconnect();
    return true;
  } catch {
    return false;
  }
}

export function useAudioRecorder(): [AudioRecorderState, AudioRecorderControls] {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [waveform, setWaveform] = useState<Uint8Array | null>(null);
  const [streaming, setStreaming] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const delayNodeRef = useRef<DelayNode | null>(null);
  const destinationNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const startTimeRef = useRef(0);
  const capturedDurationRef = useRef(0);
  const capturePausedRef = useRef(false);
  const captureStartedRef = useRef(false);
  const resolveStopRef = useRef<((blob: Blob | null) => void) | null>(null);
  const startGenerationRef = useRef(0);
  const invalidatePendingStart = useCallback(() => {
    startGenerationRef.current++;
  }, []);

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
  const gapSilenceMsRef = useRef<(() => number) | null>(null);
  const speechGatePendingRef = useRef(false);
  const speechCaptureStartingRef = useRef(false);
  const speechCaptureStarterRef = useRef<(() => void) | null>(null);
  const captureDelayMsRef = useRef(0);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      invalidatePendingStart();
      cancelAnimationFrame(rafRef.current);
      if (timerRef.current) clearInterval(timerRef.current);
      if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
      const recordingStream = recordingStreamRef.current;
      if (recordingStream && recordingStream !== streamRef.current) {
        recordingStream.getTracks().forEach((t) => t.stop());
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      disconnectAudioNode(sourceNodeRef.current);
      disconnectAudioNode(delayNodeRef.current);
      audioCtxRef.current?.close();
    };
  }, [invalidatePendingStart]);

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
      if (gapDetector?.push(
        rms,
        Date.now(),
        gapEnabledRef.current?.() ?? false,
        gapSilenceMsRef.current?.(),
      )) {
        gapCallbackRef.current?.();
      }
      if (
        speechGatePendingRef.current &&
        gapDetector?.getSpeechStartedAt() !== undefined
      ) {
        speechCaptureStarterRef.current?.();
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

  const stopVisualTracking = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  const startVisualTracking = useCallback(() => {
    stopVisualTracking();
    rafRef.current = requestAnimationFrame(updateWaveform);
    timerRef.current = setInterval(() => {
      const activeDuration = !captureStartedRef.current || capturePausedRef.current
        ? 0
        : Math.max(0, Date.now() - startTimeRef.current);
      setElapsed(Math.floor((capturedDurationRef.current + activeDuration) / 1000));
    }, 1000 / FPS);
  }, [stopVisualTracking, updateWaveform]);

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
    const stream = recordingStreamRef.current ?? streamRef.current;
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
            next.start(RECORDER_DATA_TIMESLICE_MS);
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
    const startGeneration = ++startGenerationRef.current;
    setPhase("warming");
    capturedDurationRef.current = 0;
    capturePausedRef.current = false;
    captureStartedRef.current = false;
    recordingStreamRef.current = null;
    sourceNodeRef.current = null;
    delayNodeRef.current = null;
    destinationNodeRef.current = null;
    speechGatePendingRef.current = false;
    speechCaptureStartingRef.current = false;
    speechCaptureStarterRef.current = null;
    captureDelayMsRef.current = 0;

    const useStreaming = !!(options?.chunkMs && options.chunkMs > 0 && options.onChunk);
    const startOnSpeech = options?.startOnSpeech !== undefined;
    const minimumSpeechMs = Math.max(
      0,
      options?.gapDetection?.minimumSpeechMs ?? DEFAULT_MINIMUM_SPEECH_MS,
    );
    streamingRef.current = useStreaming;
    chunkMsRef.current = options?.chunkMs ?? 0;
    onChunkRef.current = options?.onChunk ?? null;
    seqRef.current = 0;
    stopRequestedRef.current = false;
    vadThresholdRef.current = useStreaming && typeof options?.vadThreshold === "number" && options.vadThreshold > 0
      ? options.vadThreshold
      : null;
    chunkVoicedFramesRef.current = 0;
    gapDetectorRef.current = options?.gapDetection || startOnSpeech
      ? new AudioGapDetector({
          silenceMs: options?.gapDetection?.silenceMs,
          minimumSpeechMs,
          minimumRecordingMs: options?.gapDetection?.minimumRecordingMs,
          minimumRms: options?.gapDetection?.minimumRms,
        })
      : null;
    gapEnabledRef.current = options?.gapDetection?.isEnabled ?? null;
    gapCallbackRef.current = options?.gapDetection?.onGap ?? null;
    gapSilenceMsRef.current = options?.gapDetection?.getSilenceMs ?? null;
    setStreaming(useStreaming);

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: options?.deviceId
        ? { deviceId: { ideal: options.deviceId } }
        : true,
    });
    if (startGeneration !== startGenerationRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;

    // Set up analyser for live waveform
    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    sourceNodeRef.current = source;
    const analyser = audioCtx.createAnalyser();
    // 2048 covers ~21ms of audio per RAF frame (vs 2.7ms at fftSize=256), which
    // is required for the VAD RMS to actually reflect what the mic is hearing.
    analyser.fftSize = 2048;
    source.connect(analyser);
    analyserRef.current = analyser;

    // Brave can leave a Web Audio context suspended even after microphone
    // access succeeds. Resume every recorder mode so waveform and speech
    // detection receive samples for ordinary voice messages too.
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        // Some browsers resume automatically once the microphone is active.
      }
    }
    if (startGeneration !== startGenerationRef.current) return;

    // MediaRecorder -- Safari only supports audio/mp4
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    ) ?? "";
    mimeTypeRef.current = mimeType;

    if (startOnSpeech) {
      const preRollMs = Math.max(
        0,
        options?.startOnSpeech?.preRollMs ?? DEFAULT_SPEECH_PRE_ROLL_MS,
      );
      // Speech is confirmed only after minimumSpeechMs. Delaying by that plus
      // the requested pre-roll means capture begins preRollMs before the first
      // confirmed speech sample, without trimming or joining encoded chunks.
      const captureDelayMs = preRollMs + minimumSpeechMs;
      const delay = audioCtx.createDelay(Math.max(1, captureDelayMs / 1000 + 0.25));
      delay.delayTime.value = captureDelayMs / 1000;
      const destination = audioCtx.createMediaStreamDestination();
      source.connect(delay);
      delay.connect(destination);
      delayNodeRef.current = delay;
      destinationNodeRef.current = destination;
      recordingStreamRef.current = destination.stream;
      captureDelayMsRef.current = captureDelayMs;
      speechGatePendingRef.current = true;

      speechCaptureStarterRef.current = () => {
        if (
          startGeneration !== startGenerationRef.current ||
          !speechGatePendingRef.current ||
          speechCaptureStartingRef.current
        ) {
          return;
        }
        const speechStartedAt = gapDetectorRef.current?.getSpeechStartedAt();
        if (speechStartedAt === undefined) return;

        speechGatePendingRef.current = false;
        speechCaptureStartingRef.current = true;
        try {
          const recorder = buildRecorder(mimeType);
          mediaRecorderRef.current = recorder;
          recorder.onstart = () => {
            speechCaptureStartingRef.current = false;
            if (startGeneration !== startGenerationRef.current) return;
            if (useStreaming) scheduleNextCycle();
            startTimeRef.current = speechStartedAt - preRollMs;
            captureStartedRef.current = true;
            setPhase("recording");
          };
          recorder.start(RECORDER_DATA_TIMESLICE_MS);
        } catch {
          speechCaptureStartingRef.current = false;
          stopVisualTracking();
          const delayedStream = recordingStreamRef.current;
          if (delayedStream && delayedStream !== streamRef.current) {
            delayedStream.getTracks().forEach((track) => track.stop());
          }
          streamRef.current?.getTracks().forEach((track) => track.stop());
          disconnectAudioNode(sourceNodeRef.current);
          disconnectAudioNode(delayNodeRef.current);
          void audioCtxRef.current?.close();
          streamRef.current = null;
          recordingStreamRef.current = null;
          mediaRecorderRef.current = null;
          sourceNodeRef.current = null;
          delayNodeRef.current = null;
          destinationNodeRef.current = null;
          analyserRef.current = null;
          audioCtxRef.current = null;
          speechCaptureStarterRef.current = null;
          captureDelayMsRef.current = 0;
          captureStartedRef.current = false;
          setStreaming(false);
          setPhase("idle");
          setElapsed(0);
          setWaveform(null);
        }
      };

      setPhase("listening");
      setElapsed(0);
      startVisualTracking();
      return;
    }

    recordingStreamRef.current = stream;
    const recorder = buildRecorder(mimeType);
    mediaRecorderRef.current = recorder;

    // Wait for the recorder to actually start capturing before transitioning
    await new Promise<void>((resolve) => {
      recorder.onstart = () => {
        if (startGeneration === startGenerationRef.current && useStreaming) {
          scheduleNextCycle();
        }
        resolve();
      };
      recorder.start(RECORDER_DATA_TIMESLICE_MS);
    });

    if (startGeneration !== startGenerationRef.current) return;

    startTimeRef.current = Date.now();
    captureStartedRef.current = true;
    setPhase("recording");
    setElapsed(0);
    startVisualTracking();
  }, [buildRecorder, scheduleNextCycle, startVisualTracking, stopVisualTracking]);

  const cleanup = useCallback(() => {
    stopVisualTracking();
    if (cycleTimerRef.current) {
      clearTimeout(cycleTimerRef.current);
      cycleTimerRef.current = undefined;
    }
    const recordingStream = recordingStreamRef.current;
    if (recordingStream && recordingStream !== streamRef.current) {
      recordingStream.getTracks().forEach((t) => t.stop());
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recordingStreamRef.current = null;
    mediaRecorderRef.current = null;
    disconnectAudioNode(sourceNodeRef.current);
    disconnectAudioNode(delayNodeRef.current);
    sourceNodeRef.current = null;
    delayNodeRef.current = null;
    destinationNodeRef.current = null;
    audioCtxRef.current?.close();
    audioCtxRef.current = null;
    analyserRef.current = null;
    smoothedRef.current = null;
    streamingRef.current = false;
    onChunkRef.current = null;
    gapDetectorRef.current = null;
    gapEnabledRef.current = null;
    gapCallbackRef.current = null;
    gapSilenceMsRef.current = null;
    speechGatePendingRef.current = false;
    speechCaptureStartingRef.current = false;
    speechCaptureStarterRef.current = null;
    captureDelayMsRef.current = 0;
    capturedDurationRef.current = 0;
    capturePausedRef.current = false;
    captureStartedRef.current = false;
    setStreaming(false);
    setPhase("idle");
    setElapsed(0);
    setWaveform(null);
  }, [stopVisualTracking]);

  const pause = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording" || capturePausedRef.current) return;
    const now = Date.now();
    try {
      recorder.pause();
    } catch {
      return;
    }
    capturedDurationRef.current += Math.max(0, now - startTimeRef.current);
    capturePausedRef.current = true;
    stopVisualTracking();
    if (cycleTimerRef.current) {
      clearTimeout(cycleTimerRef.current);
      cycleTimerRef.current = undefined;
    }
    gapDetectorRef.current?.pause(now);
    setElapsed(Math.floor(capturedDurationRef.current / 1000));
    setPhase("paused");
  }, [stopVisualTracking]);

  const resume = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "paused" || !capturePausedRef.current) return;
    const now = Date.now();
    try {
      recorder.resume();
    } catch {
      return;
    }
    capturePausedRef.current = false;
    startTimeRef.current = now;
    gapDetectorRef.current?.resume(now);
    if (streamingRef.current) scheduleNextCycle();
    setPhase("recording");
    startVisualTracking();
  }, [scheduleNextCycle, startVisualTracking]);

  const stop = useCallback(async (): Promise<Blob | null> => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || (recorder.state !== "recording" && recorder.state !== "paused")) {
      cleanup();
      return null;
    }

    // In streaming mode there is no minimum -- stop emits the final chunk and resolves null.
    // In one-shot mode enforce a minimum so accidental taps don't ship empty audio.
    if (!streamingRef.current) {
      const activeDuration = capturePausedRef.current
        ? 0
        : Math.max(0, Date.now() - startTimeRef.current);
      const duration = capturedDurationRef.current + activeDuration;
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

    stopVisualTracking();
    const captureDelayMs = captureDelayMsRef.current;
    if (captureDelayMs > 0 && recorder.state === "recording") {
      const source = sourceNodeRef.current;
      const delay = delayNodeRef.current;
      if (source && delay) {
        if (!disconnectAudioNode(source, delay)) disconnectAudioNode(source);
      }
      const lastSpeechAt = gapDetectorRef.current?.getLastSpeechAt() ?? Date.now();
      const remainingDelayMs = Math.min(
        captureDelayMs,
        Math.max(0, captureDelayMs - (Date.now() - lastSpeechAt)),
      );
      if (remainingDelayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.ceil(remainingDelayMs));
        });
      }
      if (
        mediaRecorderRef.current !== recorder ||
        (recorder.state !== "recording" && recorder.state !== "paused")
      ) {
        cleanup();
        return null;
      }
    }

    const wasStreaming = streamingRef.current;
    return new Promise<Blob | null>((resolve) => {
      resolveStopRef.current = (blob) => {
        // Stop media. In one-shot mode keep the current capture phase so the caller can
        // transition to "sending" while the blob is uploaded. In streaming mode the
        // chunks were already shipped, so go straight to idle.
        stopVisualTracking();
        const recordingStream = recordingStreamRef.current;
        if (recordingStream && recordingStream !== streamRef.current) {
          recordingStream.getTracks().forEach((t) => t.stop());
        }
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        recordingStreamRef.current = null;
        mediaRecorderRef.current = null;
        disconnectAudioNode(sourceNodeRef.current);
        disconnectAudioNode(delayNodeRef.current);
        sourceNodeRef.current = null;
        delayNodeRef.current = null;
        destinationNodeRef.current = null;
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
        gapSilenceMsRef.current = null;
        speechGatePendingRef.current = false;
        speechCaptureStartingRef.current = false;
        speechCaptureStarterRef.current = null;
        captureDelayMsRef.current = 0;
        capturedDurationRef.current = 0;
        capturePausedRef.current = false;
        captureStartedRef.current = false;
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
  }, [cleanup, stopVisualTracking]);

  const cancel = useCallback(() => {
    invalidatePendingStart();
    const recorder = mediaRecorderRef.current;
    stopRequestedRef.current = true;
    if (recorder && recorder.state !== "inactive") {
      // Clear the onstop handler so it doesn't resolve or emit a final chunk
      recorder.onstop = null;
      recorder.stop();
    }
    resolveStopRef.current = null;
    chunksRef.current = [];
    cleanup();
  }, [cleanup, invalidatePendingStart]);

  const setSending = useCallback(() => setPhase("sending"), []);
  const setWaiting = useCallback(() => {
    setPhase("waiting");
    setElapsed(0);
    setWaveform(null);
    setStreaming(false);
  }, []);
  const setIdle = useCallback(() => {
    setPhase("idle");
    setElapsed(0);
  }, []);

  const state: AudioRecorderState = { phase, elapsed, waveform, streaming };
  const controls: AudioRecorderControls = {
    start,
    stop,
    pause,
    resume,
    cancel,
    setSending,
    setWaiting,
    setIdle,
  };

  return [state, controls];
}
