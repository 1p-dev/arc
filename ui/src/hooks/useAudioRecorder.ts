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
  createAudioLevelHistory,
  pushAudioLevelSample,
  pushAudioBandSample,
  audioBandLevels,
  AUDIO_LEVEL_BANDS,
  rmsAmplitude,
  type AudioLevelHistory,
} from "@/lib/audio-level-history";
import {
  acquireAudioInput,
  activeInputIdOf,
  listAudioInputDevices,
  resolveEffectiveInputId,
  watchAudioInputDevices,
} from "@/lib/audio-input-devices";

/** Why a capture is moving to another microphone. */
type SwapReason = "device-list" | "track-ended" | "explicit";
import {
  AudioGapDetector,
  DEFAULT_MINIMUM_SPEECH_MS,
} from "@/lib/audio-gap-detector";
import {
  VoiceMediaStorageError,
  asVoiceMediaStorageError,
  createVoiceMediaStore,
  type VoiceMediaJob,
  type VoiceMediaStore,
} from "@/lib/voice-media-store";
import { isVoiceJobUploadInFlight } from "@/lib/server-composer-queue";

export type RecorderPhase =
  | "idle"
  | "warming"
  | "listening"
  | "recording"
  | "paused"
  | "recovered"
  | "sending"
  | "waiting";

export type VoiceRecorderDurability = "none" | "saving" | "saved" | "error";

export interface AudioRecorderDurableIdentity {
  ownerId: string;
  sessionKey: string;
}

export interface AudioRecordingResult {
  blob: Blob;
  jobId?: string;
  durationMs: number;
  ownerId?: string;
  sessionKey?: string;
}

export interface AudioRecorderState {
  /** Current lifecycle phase. */
  phase: RecorderPhase;
  /** Captured duration in seconds, excluding time spent paused. */
  elapsed: number;
  /**
   * Rolling microphone level history for the scrolling meter. One stable object
   * per recording: the hook writes the analyser level into it every frame and the
   * meter painter scrolls and commits it on its own frame loop. It never changes
   * identity mid-recording and is never republished per frame.
   */
  waveform: AudioLevelHistory | null;
  /** True when start() was called with a chunkMs — the recorder is emitting chunks continuously. */
  streaming: boolean;
  /** Local persistence truth. Streaming and legacy recordings report none. */
  durability?: VoiceRecorderDurability;
  /** Friendly reason why the latest durable checkpoint failed. */
  durabilityError?: string;
  /** Local playback URL for a recovered recording. */
  playbackUrl?: string;
  /** Durable recording identity, when enabled. */
  jobId?: string;
  /** True during the visible "Sending…" pause warning before a voice note auto-sends. */
  autoSendCountdownActive?: boolean;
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
  /** Stop recording and return its durable hand-off (null in streaming mode). */
  stop: () => Promise<AudioRecordingResult | null>;
  /** Pause capture without discarding buffered audio. */
  pause: () => Promise<void>;
  /** Cancel an active auto-send countdown and pause without losing capture. */
  cancelAutoSendCountdown?: () => Promise<void>;
  /** Resume a paused capture. */
  resume: () => void;
  /** Cancel recording and discard audio. */
  cancel: () => Promise<void>;
  /** Restore a stopped durable result after a later queue/upload hand-off fails. */
  restore: (recording: AudioRecordingResult) => void;
  /** Switch microphone. Takes effect immediately, including mid-recording. */
  setInputDevice: (deviceId: string) => void;
  /** Transition to the "sending" phase (shown while transcribing). */
  setSending: () => void;
  /** Stay open without capturing while the assistant turn is in progress. */
  setWaiting: () => void;
  /** Transition back to idle (call after send completes or fails). */
  setIdle: () => void;
}

const FPS = 30;
const MIN_DURATION_MS = 1000;
const DEFAULT_SPEECH_PRE_ROLL_MS = 500;
// Chrome writes a bogus 1 ms WebM duration when a recorder is stopped without
// periodic data flushes. Provider APIs then reject valid multi-second audio.
const RECORDER_DATA_TIMESLICE_MS = 1000;
const RECORDER_CHECKPOINT_EVENT_TIMEOUT_MS = 5_000;

function waitForRecorderEvent(
  recorder: MediaRecorder,
  eventName: "pause" | "dataavailable",
  trigger: () => void,
): Promise<void> {
  let settled = false;
  let resolvePromise: (() => void) | undefined;
  let rejectPromise: ((error: Error) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const cleanup = () => {
    clearTimeout(timeout);
    recorder.removeEventListener(eventName, onEvent);
  };
  const onEvent = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise?.();
  };
  recorder.addEventListener(eventName, onEvent, { once: true });
  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise?.(new VoiceMediaStorageError(
      "unavailable",
      "This browser did not confirm that the latest part of the recording was ready to save.",
    ));
  }, RECORDER_CHECKPOINT_EVENT_TIMEOUT_MS);
  try {
    trigger();
  } catch (error) {
    settled = true;
    cleanup();
    throw error;
  }
  return promise;
}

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

export function useAudioRecorder(
  durableIdentity?: AudioRecorderDurableIdentity,
): [AudioRecorderState, AudioRecorderControls] {
  const durableOwnerId = durableIdentity?.ownerId;
  const durableSessionKey = durableIdentity?.sessionKey;
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [waveform, setWaveform] = useState<AudioLevelHistory | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [durability, setDurability] = useState<VoiceRecorderDurability>("none");
  const [durabilityError, setDurabilityError] = useState<string>();
  const [playbackUrl, setPlaybackUrl] = useState<string>();
  const [durableJobId, setDurableJobId] = useState<string>();
  const [autoSendCountdownActive, setAutoSendCountdownActive] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const delayNodeRef = useRef<DelayNode | null>(null);
  const destinationNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  /** Node the mic feeds: the pre-roll delay when armed, else the destination. */
  const captureEntryNodeRef = useRef<AudioNode | null>(null);
  const preferredDeviceIdRef = useRef("");
  const activeInputIdRef = useRef<string | null>(null);
  const stopInputDeviceWatchRef = useRef<(() => void) | null>(null);
  const inputSwapInFlightRef = useRef(false);
  const swapInputDeviceRef = useRef<((reason: SwapReason) => void) | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const startTimeRef = useRef(0);
  const capturedDurationRef = useRef(0);
  const capturePausedRef = useRef(false);
  const captureStartedRef = useRef(false);
  const resolveStopRef = useRef<((blob: Blob | null) => void) | null>(null);
  const startGenerationRef = useRef(0);
  const durableStoreRef = useRef<VoiceMediaStore | null>(null);
  if (!durableStoreRef.current) durableStoreRef.current = createVoiceMediaStore();
  const durableJobIdRef = useRef<string | null>(null);
  const durableSequenceRef = useRef(0);
  const durableWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const durableTaskChainRef = useRef<Promise<void>>(Promise.resolve());
  const durableWriteErrorRef = useRef<VoiceMediaStorageError | null>(null);
  const unmountCheckpointRef = useRef<(() => void) | null>(null);
  const recoveredResultRef = useRef<AudioRecordingResult | null>(null);
  const recoveredUrlRef = useRef<string | null>(null);
  const recoveryGenerationRef = useRef(0);
  const mountGenerationRef = useRef(0);
  const mountedRef = useRef(true);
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
  const autoSendCountdownRef = useRef(false);
  const autoSendCancelledRef = useRef(false);
  const speechGatePendingRef = useRef(false);
  const speechCaptureStartingRef = useRef(false);
  const speechCaptureStarterRef = useRef<(() => void) | null>(null);
  const captureDelayMsRef = useRef(0);

  const currentDurationMs = useCallback(() => {
    const activeDuration = !captureStartedRef.current || capturePausedRef.current
      ? 0
      : Math.max(0, Date.now() - startTimeRef.current);
    return capturedDurationRef.current + activeDuration;
  }, []);

  const revokeRecoveredUrl = useCallback(() => {
    if (recoveredUrlRef.current) URL.revokeObjectURL(recoveredUrlRef.current);
    recoveredUrlRef.current = null;
    setPlaybackUrl(undefined);
  }, []);

  const reportDurabilityError = useCallback((error: unknown) => {
    const storageError = asVoiceMediaStorageError(error);
    durableWriteErrorRef.current = storageError;
    if (mountedRef.current) {
      setDurability("error");
      setDurabilityError(storageError.message);
    }
    return storageError;
  }, []);

  const awaitDurableWrites = useCallback(async () => {
    await durableWriteChainRef.current;
    if (durableWriteErrorRef.current) throw durableWriteErrorRef.current;
  }, []);

  const trackDurableTask = useCallback(<T,>(task: Promise<T>): Promise<T> => {
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    durableTaskChainRef.current = Promise.all([
      durableTaskChainRef.current,
      settled,
    ]).then(() => undefined);
    return task;
  }, []);

  const enqueueDurableChunk = useCallback((blob: Blob) => {
    const jobId = durableJobIdRef.current;
    if (!jobId || streamingRef.current || blob.size <= 0) return;
    const sequence = durableSequenceRef.current++;
    const store = durableStoreRef.current!;
    const write = durableWriteChainRef.current.then(async () => {
      if (durableWriteErrorRef.current) throw durableWriteErrorRef.current;
      await store.appendChunk(jobId, { sequence, blob });
    });
    // Periodic chunks are persisted in the background. Only explicit
    // Pause and Stop checkpoints change the visible durability state.
    durableWriteChainRef.current = write.then(
      () => undefined,
      (error) => {
        reportDurabilityError(error);
      },
    );
  }, [reportDurabilityError]);

  const flushLatestDurableData = useCallback(async (recorder: MediaRecorder) => {
    if (!durableJobIdRef.current || streamingRef.current) return;
    try {
      await waitForRecorderEvent(recorder, "dataavailable", () => recorder.requestData());
    } catch (error) {
      throw reportDurabilityError(new VoiceMediaStorageError(
        "unavailable",
        "This browser could not save the latest part of the recording safely.",
        error,
      ));
    }
    await awaitDurableWrites();
  }, [awaitDurableWrites, reportDurabilityError]);

  const showRecoveredRecording = useCallback((recording: AudioRecordingResult) => {
    revokeRecoveredUrl();
    const url = URL.createObjectURL(recording.blob);
    recoveredUrlRef.current = url;
    recoveredResultRef.current = recording;
    durableJobIdRef.current = recording.jobId ?? null;
    capturedDurationRef.current = recording.durationMs;
    capturePausedRef.current = true;
    captureStartedRef.current = false;
    setDurableJobId(recording.jobId);
    setPlaybackUrl(url);
    setElapsed(Math.floor(recording.durationMs / 1000));
    setWaveform(null);
    setStreaming(false);
    const durabilityFailure = durableWriteErrorRef.current;
    setDurability(durabilityFailure ? "error" : recording.jobId ? "saved" : "none");
    setDurabilityError(durabilityFailure?.message);
    setPhase("recovered");
  }, [revokeRecoveredUrl]);

  useEffect(() => {
    const generation = ++recoveryGenerationRef.current;
    let cancelled = false;
    if (!durableOwnerId || !durableSessionKey) return;
    const store = durableStoreRef.current!;
    setDurability("saving");
    setDurabilityError(undefined);
    const recovery = (async () => {
      try {
        await store.open();
        await store.pruneExpired();
        const jobs = await store.listByOwner(durableOwnerId);
        const candidate = jobs
          .filter((job) => (
            job.sessionKey === durableSessionKey
            && ["recording", "paused", "ready", "uploading", "recovered"].includes(job.status)
            && job.chunkCount > 0
            && !isVoiceJobUploadInFlight(durableSessionKey, job.id)
          ))
          .sort((a, b) => (
            b.updatedAt - a.updatedAt
            || b.createdAt - a.createdAt
            || b.id.localeCompare(a.id)
          ))[0];
        if (cancelled || generation !== recoveryGenerationRef.current || mediaRecorderRef.current) {
          return;
        }
        if (!candidate) {
          setDurability("none");
          return;
        }
        const recovered: VoiceMediaJob = candidate.status === "recovered"
          ? candidate
          : await store.checkpointJob(candidate.id, { status: "recovered" });
        const blob = await store.reconstructBlob(recovered.id);
        if (cancelled || generation !== recoveryGenerationRef.current || mediaRecorderRef.current) {
          return;
        }
        showRecoveredRecording({
          blob,
          jobId: recovered.id,
          durationMs: recovered.durationMs ?? 0,
          ownerId: recovered.ownerId,
          sessionKey: recovered.sessionKey,
        });
      } catch (error) {
        if (!cancelled && generation === recoveryGenerationRef.current) {
          reportDurabilityError(error);
        }
      }
    })();
    void trackDurableTask(recovery);
    return () => {
      cancelled = true;
    };
  }, [
    durableOwnerId,
    durableSessionKey,
    reportDurabilityError,
    showRecoveredRecording,
    trackDurableTask,
  ]);

  // Clean up on unmount
  useEffect(() => {
    const generationRef = mountGenerationRef;
    const mountGeneration = ++generationRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      invalidatePendingStart();
      cancelAnimationFrame(rafRef.current);
      if (timerRef.current) clearInterval(timerRef.current);
      if (cycleTimerRef.current) clearTimeout(cycleTimerRef.current);
      const recorder = mediaRecorderRef.current;
      const jobId = durableJobIdRef.current;
      const store = durableStoreRef.current!;
      const closeAfterDurableTasks = async (checkpoint?: () => Promise<unknown>) => {
        try {
          await durableWriteChainRef.current;
          await durableTaskChainRef.current;
          if (!durableWriteErrorRef.current && checkpoint) await checkpoint();
        } catch {
          // The durable state already carries the useful failure. Closing the
          // connection must not turn an unmount into an unhandled rejection.
        } finally {
          // React Strict Mode immediately remounts effects on the same hook.
          // A cleanup from the superseded effect must not close its live store.
          if (generationRef.current === mountGeneration) store.close();
        }
      };
      if (
        recorder
        && jobId
        && !streamingRef.current
        && (recorder.state === "recording" || recorder.state === "paused")
      ) {
        stopRequestedRef.current = true;
        const durationMs = currentDurationMs();
        unmountCheckpointRef.current = () => {
          void closeAfterDurableTasks(() => store.checkpointJob(jobId, {
            status: "recovered",
            durationMs,
          }));
        };
        try { recorder.requestData(); } catch { /* prior chunks remain recoverable */ }
        try {
          recorder.stop();
        } catch {
          // A recorder that cannot emit its final stop event still leaves every
          // previously persisted chunk recoverable.
          unmountCheckpointRef.current();
          unmountCheckpointRef.current = null;
        }
      } else if (recorder && jobId && !streamingRef.current && recorder.state === "inactive") {
        // stop() was called and its ordered onstop event has not run yet. The
        // normal finaliser runs first, then onstop invokes this close barrier.
        unmountCheckpointRef.current = () => {
          void closeAfterDurableTasks();
        };
      } else {
        void closeAfterDurableTasks();
      }
      const recordingStream = recordingStreamRef.current;
      if (recordingStream && recordingStream !== streamRef.current) {
        recordingStream.getTracks().forEach((t) => t.stop());
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      disconnectAudioNode(sourceNodeRef.current);
      disconnectAudioNode(delayNodeRef.current);
      audioCtxRef.current?.close();
      if (recoveredUrlRef.current) URL.revokeObjectURL(recoveredUrlRef.current);
    };
  }, [currentDurationMs, invalidatePendingStart]);

  // Rolling level history behind the scrolling meter. The painter scrolls it on its own
  // frame loop; the hook only writes the level. Survives pause, reset per recording.
  const levelHistoryRef = useRef<AudioLevelHistory | null>(null);
  // Reused every frame: the analyser's spectrum and the three band levels drawn from it.
  const spectrumRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const bandLevelsRef = useRef(new Float32Array(AUDIO_LEVEL_BANDS));

  const updateWaveform = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteTimeDomainData(data);

    // One RMS over the full buffer (normalised 0..1) feeds the meter and VAD gating.
    const rms = rmsAmplitude(data);
    // Count how many frames in the current chunk window exceeded the threshold.
    const vadThreshold = vadThresholdRef.current;
    const gapDetector = gapDetectorRef.current;
    if (vadThreshold !== null || gapDetector) {
      if (vadThreshold !== null && rms >= vadThreshold) chunkVoicedFramesRef.current++;
      const now = Date.now();
      const gapEnabled = (gapEnabledRef.current?.() ?? false) && !autoSendCancelledRef.current;
      const gapFired = gapDetector?.push(rms, now, gapEnabled, gapSilenceMsRef.current?.()) ?? false;
      const pending = !gapFired && captureStartedRef.current && !capturePausedRef.current && (gapDetector?.isPendingAutoSend(now, gapEnabled) ?? false);
      if (autoSendCountdownRef.current !== pending) {
        autoSendCountdownRef.current = pending;
        setAutoSendCountdownActive(pending);
      }
      if (gapFired) gapCallbackRef.current?.();
      if (
        speechGatePendingRef.current &&
        gapDetector?.getSpeechStartedAt() !== undefined
      ) {
        speechCaptureStarterRef.current?.();
      }
    }

    const history = levelHistoryRef.current;
    if (history) {
      pushAudioLevelSample(history, rms);
      // The meter's bass, mid and treble: the browser computes the spectrum, this reads it.
      if (spectrumRef.current?.length !== analyser.frequencyBinCount) {
        spectrumRef.current = new Uint8Array(analyser.frequencyBinCount);
      }
      const spectrum = spectrumRef.current;
      analyser.getByteFrequencyData(spectrum);
      pushAudioBandSample(
        history,
        audioBandLevels(spectrum, analyser.context.sampleRate, history.current, bandLevelsRef.current, history.bandGain),
      );
    }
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
      if (e.data.size > 0) {
        chunksRef.current.push(e.data);
        if (!streamingRef.current) enqueueDurableChunk(e.data);
      }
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
      unmountCheckpointRef.current?.();
      unmountCheckpointRef.current = null;
    };

    return recorder;
  }, [enqueueDurableChunk, scheduleNextCycle]);

  /** A yanked device ends its track; nothing else reports a dead microphone. */
  const attachInputTrackWatch = useCallback((stream: MediaStream) => {
    stream.getAudioTracks().forEach((track) => {
      track.onended = () => { void swapInputDeviceRef.current?.("track-ended"); };
    });
  }, []);

  /**
   * Move an in-progress capture onto another microphone. Only the source node
   * is replaced -- the MediaRecorder keeps consuming the destination stream, so
   * the take survives as one continuous recording.
   */
  const swapInputDevice = useCallback(async (reason: SwapReason) => {
    const audioCtx = audioCtxRef.current;
    const entry = captureEntryNodeRef.current;
    const analyser = analyserRef.current;
    if (!audioCtx || !entry || !analyser || inputSwapInFlightRef.current) return;

    if (reason === "device-list") {
      const target = resolveEffectiveInputId(
        await listAudioInputDevices(),
        preferredDeviceIdRef.current,
      );
      // null means the browser will not say which device is default (Firefox,
      // Safari). Guessing would move a good recording onto the wrong mic.
      if (!target || target === activeInputIdRef.current) return;
    }

    inputSwapInFlightRef.current = true;
    const generation = startGenerationRef.current;
    try {
      // An explicit choice is binding. A device-list swap is not: it lets the
      // browser pick the nearest thing rather than failing over a device that
      // has just vanished.
      const next = await acquireAudioInput({
        preferredId: preferredDeviceIdRef.current,
        binding: reason === "explicit",
      });
      if (generation !== startGenerationRef.current || !audioCtxRef.current) {
        next.getTracks().forEach((track) => track.stop());
        return;
      }
      const previous = streamRef.current;
      disconnectAudioNode(sourceNodeRef.current);
      const source = audioCtx.createMediaStreamSource(next);
      source.connect(analyser);
      source.connect(entry);
      sourceNodeRef.current = source;
      streamRef.current = next;
      activeInputIdRef.current = activeInputIdOf(next);
      attachInputTrackWatch(next);
      previous?.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
    } catch (error) {
      // Stay on the current microphone: a failed switch must never cost the
      // operator the recording they are part-way through. Log it, though --
      // swallowing this silently makes "the picker did nothing" undiagnosable.
      console.error(
        `[recorder] microphone switch to ${preferredDeviceIdRef.current || "system default"} failed:`,
        error,
      );
    } finally {
      inputSwapInFlightRef.current = false;
    }
  }, [attachInputTrackWatch]);
  // Broken out through a ref: the track watcher arms the swap, and the swap
  // re-arms the watcher on the replacement track.
  swapInputDeviceRef.current = swapInputDevice;

  const startInputDeviceWatch = useCallback(() => {
    stopInputDeviceWatchRef.current?.();
    const stream = streamRef.current;
    if (stream) attachInputTrackWatch(stream);
    stopInputDeviceWatchRef.current = watchAudioInputDevices(() => {
      void swapInputDevice("device-list");
    });
  }, [attachInputTrackWatch, swapInputDevice]);

  const start = useCallback(async (options?: StartOptions) => {
    const startGeneration = ++startGenerationRef.current;
    recoveryGenerationRef.current++;
    unmountCheckpointRef.current = null;
    revokeRecoveredUrl();
    recoveredResultRef.current = null;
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
    // MediaRecorder capability checks do not need a live stream, so choose the
    // format and create the durable job before requesting microphone capture.
    const mimeType = typeof MediaRecorder === "undefined"
      ? "audio/webm"
      : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(
        (candidate) => MediaRecorder.isTypeSupported(candidate),
      ) ?? "audio/webm";
    mimeTypeRef.current = mimeType;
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
    autoSendCancelledRef.current = false;
    autoSendCountdownRef.current = false;
    setAutoSendCountdownActive(false);
    setStreaming(useStreaming);

    durableJobIdRef.current = null;
    durableSequenceRef.current = 0;
    durableWriteChainRef.current = Promise.resolve();
    durableWriteErrorRef.current = null;
    setDurableJobId(undefined);
    setDurabilityError(undefined);
    if (durableOwnerId && durableSessionKey && !useStreaming) {
      setDurability("saving");
      try {
        const store = durableStoreRef.current!;
        await store.open();
        await store.pruneExpired();
        const job = await store.createJob({
          ownerId: durableOwnerId,
          sessionKey: durableSessionKey,
          mimeType,
        });
        if (startGeneration !== startGenerationRef.current) {
          await store.deleteJob(job.id);
          return;
        }
        durableJobIdRef.current = job.id;
        setDurableJobId(job.id);
        setDurability("saved");
      } catch (error) {
        setPhase("idle");
        throw reportDurabilityError(error);
      }
    } else {
      // Streaming voice uses its existing server pipeline; legacy callers have
      // no durable identity. Neither path may claim browser durability.
      setDurability("none");
    }

    let stream: MediaStream;
    preferredDeviceIdRef.current = options?.deviceId ?? "";
    try {
      // Binding here too: a stored preference is an explicit choice made
      // earlier, and `ideal` would let the browser open the default instead
      // while the panel still showed the chosen device. An unplugged device
      // still falls back rather than failing the recording.
      stream = await acquireAudioInput({
        preferredId: preferredDeviceIdRef.current,
        binding: true,
      });
    } catch (error) {
      const jobId = durableJobIdRef.current;
      if (jobId) await durableStoreRef.current?.deleteJob(jobId);
      durableJobIdRef.current = null;
      setDurableJobId(undefined);
      setDurability("none");
      throw error;
    }
    if (startGeneration !== startGenerationRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;
    activeInputIdRef.current = activeInputIdOf(stream);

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
    levelHistoryRef.current = createAudioLevelHistory();
    setWaveform(levelHistoryRef.current);

    // MediaRecorder always captures from a Web Audio destination, never the raw
    // mic stream. That indirection is what lets a mid-recording device switch
    // replace the source node without the recorder noticing: recording the raw
    // stream would force a stop/restart, splitting one take into two files.
    const destination = audioCtx.createMediaStreamDestination();
    destination.channelCount = 1;
    destination.channelCountMode = "explicit";
    destinationNodeRef.current = destination;
    recordingStreamRef.current = destination.stream;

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
      source.connect(delay);
      delay.connect(destination);
      delayNodeRef.current = delay;
      captureEntryNodeRef.current = delay;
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
      startInputDeviceWatch();
      return;
    }

    source.connect(destination);
    captureEntryNodeRef.current = destination;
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
    startInputDeviceWatch();
  }, [
    startInputDeviceWatch,
    buildRecorder,
    durableOwnerId,
    durableSessionKey,
    reportDurabilityError,
    revokeRecoveredUrl,
    scheduleNextCycle,
    startVisualTracking,
    stopVisualTracking,
  ]);

  const cleanup = useCallback((preserveUi = false) => {
    stopVisualTracking();
    stopInputDeviceWatchRef.current?.();
    stopInputDeviceWatchRef.current = null;
    activeInputIdRef.current = null;
    if (cycleTimerRef.current) {
      clearTimeout(cycleTimerRef.current);
      cycleTimerRef.current = undefined;
    }
    const recordingStream = recordingStreamRef.current;
    if (recordingStream && recordingStream !== streamRef.current) {
      recordingStream.getTracks().forEach((t) => t.stop());
    }
    streamRef.current?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    streamRef.current = null;
    recordingStreamRef.current = null;
    mediaRecorderRef.current = null;
    disconnectAudioNode(sourceNodeRef.current);
    disconnectAudioNode(delayNodeRef.current);
    sourceNodeRef.current = null;
    delayNodeRef.current = null;
    destinationNodeRef.current = null;
    captureEntryNodeRef.current = null;
    audioCtxRef.current?.close();
    audioCtxRef.current = null;
    analyserRef.current = null;
    levelHistoryRef.current = null;
    streamingRef.current = false;
    onChunkRef.current = null;
    gapDetectorRef.current = null;
    gapEnabledRef.current = null;
    gapCallbackRef.current = null;
    gapSilenceMsRef.current = null;
    autoSendCancelledRef.current = false;
    autoSendCountdownRef.current = false;
    setAutoSendCountdownActive(false);
    speechGatePendingRef.current = false;
    speechCaptureStartingRef.current = false;
    speechCaptureStarterRef.current = null;
    captureDelayMsRef.current = 0;
    capturedDurationRef.current = 0;
    capturePausedRef.current = false;
    captureStartedRef.current = false;
    setStreaming(false);
    if (!preserveUi) {
      setPhase("idle");
      setElapsed(0);
      setWaveform(null);
    }
  }, [stopVisualTracking]);

  const pause = useCallback(async () => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording" || capturePausedRef.current) return;
    const now = Date.now();
    const jobId = durableJobIdRef.current;
    const durablePause = Boolean(jobId && !streamingRef.current);
    let pauseConfirmed: Promise<void> | undefined;
    try {
      pauseConfirmed = durablePause
        ? waitForRecorderEvent(recorder, "pause", () => recorder.pause())
        : undefined;
      if (!durablePause) recorder.pause();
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
    autoSendCountdownRef.current = false;
    setAutoSendCountdownActive(false);
    setElapsed(Math.floor(capturedDurationRef.current / 1000));
    setPhase("paused");
    if (!jobId || !durablePause) return;
    setDurability("saving");
    setDurabilityError(undefined);
    const checkpoint = (async () => {
      await pauseConfirmed;
      await flushLatestDurableData(recorder);
      if (stopRequestedRef.current || durableJobIdRef.current !== jobId) return;
      await durableStoreRef.current!.checkpointJob(jobId, {
        status: "paused",
        durationMs: capturedDurationRef.current,
      });
      if (durableJobIdRef.current === jobId) setDurability("saved");
    })();
    try {
      await trackDurableTask(checkpoint);
    } catch (error) {
      reportDurabilityError(error);
    }
  }, [flushLatestDurableData, reportDurabilityError, stopVisualTracking, trackDurableTask]);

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

  const cancelAutoSendCountdown = useCallback(async () => {
    autoSendCancelledRef.current = true;
    autoSendCountdownRef.current = false;
    setAutoSendCountdownActive(false);
    await pause();
  }, [pause]);

  const stop = useCallback(async (): Promise<AudioRecordingResult | null> => {
    if (recoveredResultRef.current) return recoveredResultRef.current;
    const recorder = mediaRecorderRef.current;
    if (!recorder || (recorder.state !== "recording" && recorder.state !== "paused")) {
      cleanup();
      return null;
    }

    const durationMs = currentDurationMs();

    // In streaming mode there is no minimum -- stop emits the final chunk and resolves null.
    // In one-shot mode enforce a minimum so accidental taps don't ship empty audio.
    if (!streamingRef.current) {
      if (durationMs < MIN_DURATION_MS) {
        const jobId = durableJobIdRef.current;
        if (jobId) await durableStoreRef.current?.deleteJob(jobId);
        durableJobIdRef.current = null;
        setDurableJobId(undefined);
        setDurability("none");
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
    autoSendCountdownRef.current = false;
    setAutoSendCountdownActive(false);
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
    const jobId = durableJobIdRef.current ?? undefined;
    return new Promise<AudioRecordingResult | null>((resolve, reject) => {
      resolveStopRef.current = (blob) => {
        const finalisation = (async () => {
          try {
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
            levelHistoryRef.current = null;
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
              setDurability("none");
              setPhase("idle");
              setElapsed(0);
              resolve(null);
              return;
            }
            if (!blob || blob.size === 0) {
              resolve(null);
              return;
            }
            const recording: AudioRecordingResult = {
              blob,
              jobId,
              durationMs,
              ownerId: durableOwnerId,
              sessionKey: durableSessionKey,
            };
            recoveredResultRef.current = recording;
            if (jobId) {
              setDurability("saving");
              try {
                await awaitDurableWrites();
                await durableStoreRef.current!.checkpointJob(jobId, {
                  status: "ready",
                  durationMs,
                });
                setDurability("saved");
              } catch (error) {
                const storageError = reportDurabilityError(error);
                showRecoveredRecording(recording);
                reject(storageError);
                return;
              }
            }
            resolve(recording);
          } catch (error) {
            reject(reportDurabilityError(error));
          }
        })();
        void trackDurableTask(finalisation);
      };
      // Request any buffered data before stopping
      try { recorder.requestData(); } catch { /* not all browsers support this */ }
      recorder.stop();
    });
  }, [
    awaitDurableWrites,
    cleanup,
    currentDurationMs,
    durableOwnerId,
    durableSessionKey,
    reportDurabilityError,
    showRecoveredRecording,
    stopVisualTracking,
    trackDurableTask,
  ]);

  const cancel = useCallback(async () => {
    invalidatePendingStart();
    const recorder = mediaRecorderRef.current;
    const jobId = durableJobIdRef.current;
    const preservedResult = recoveredResultRef.current;
    const preservedDurationMs = preservedResult?.durationMs ?? currentDurationMs();
    stopRequestedRef.current = true;
    if (recorder && recorder.state !== "inactive") {
      // Clear the onstop handler so it doesn't resolve or emit a final chunk
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.stop();
    }
    resolveStopRef.current = null;
    chunksRef.current = [];
    cleanup(Boolean(jobId));
    unmountCheckpointRef.current = null;
    if (jobId) {
      const deletion = (async () => {
        await durableWriteChainRef.current;
        await durableStoreRef.current?.deleteJob(jobId);
      })();
      try {
        await trackDurableTask(deletion);
      } catch (error) {
        const storageError = reportDurabilityError(new VoiceMediaStorageError(
          "unavailable",
          "This browser couldn’t delete the saved recording. It is still available here.",
          error,
        ));
        durableJobIdRef.current = jobId;
        setDurableJobId(jobId);
        let recording = preservedResult;
        if (!recording) {
          try {
            const blob = await durableStoreRef.current!.reconstructBlob(jobId);
            recording = {
              blob,
              jobId,
              durationMs: preservedDurationMs,
              ownerId: durableOwnerId,
              sessionKey: durableSessionKey,
            };
          } catch {
            setPhase("recovered");
          }
        }
        if (recording) showRecoveredRecording(recording);
        throw storageError;
      }
    }
    recoveredResultRef.current = null;
    revokeRecoveredUrl();
    durableJobIdRef.current = null;
    durableWriteErrorRef.current = null;
    setDurableJobId(undefined);
    setDurability("none");
    setDurabilityError(undefined);
    cleanup();
  }, [
    cleanup,
    currentDurationMs,
    durableOwnerId,
    durableSessionKey,
    invalidatePendingStart,
    reportDurabilityError,
    revokeRecoveredUrl,
    showRecoveredRecording,
    trackDurableTask,
  ]);

  const restore = useCallback((recording: AudioRecordingResult) => {
    showRecoveredRecording(recording);
    if (recording.jobId) {
      const checkpoint = durableStoreRef.current!.checkpointJob(recording.jobId, {
        status: "recovered",
        durationMs: recording.durationMs,
      });
      void trackDurableTask(checkpoint).catch(reportDurabilityError);
    }
  }, [reportDurabilityError, showRecoveredRecording, trackDurableTask]);

  /**
   * Change microphone. Applies to the capture in progress, if there is one.
   * Deliberately unconditional: an operator picking a device again after a
   * failed switch must get a fresh attempt, not a silent no-op.
   */
  const setInputDevice = useCallback((deviceId: string) => {
    preferredDeviceIdRef.current = deviceId.trim();
    if (audioCtxRef.current) void swapInputDevice("explicit");
  }, [swapInputDevice]);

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

  const state: AudioRecorderState = {
    phase,
    elapsed,
    waveform,
    streaming,
    durability,
    ...(durabilityError ? { durabilityError } : {}),
    ...(playbackUrl ? { playbackUrl } : {}),
    ...(durableJobId ? { jobId: durableJobId } : {}),
    autoSendCountdownActive,
  };
  const controls: AudioRecorderControls = {
    start,
    stop,
    pause,
    cancelAutoSendCountdown,
    resume,
    cancel,
    restore,
    setInputDevice,
    setSending,
    setWaiting,
    setIdle,
  };

  return [state, controls];
}
