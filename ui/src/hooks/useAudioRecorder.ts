/**
 * Hook for recording audio via MediaRecorder with live waveform data.
 *
 * Exposes a three-phase lifecycle:
 *   idle -> warming (mic acquired, recorder starting) -> recording (capturing)
 *
 * The Composer uses `phase` to decide what UI to show.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export type RecorderPhase = "idle" | "warming" | "recording" | "sending";

export interface AudioRecorderState {
  /** Current lifecycle phase. */
  phase: RecorderPhase;
  /** Elapsed recording time in seconds (only meaningful when recording). */
  elapsed: number;
  /** Live waveform samples (0-255 range, ~64 bars). Updated at ~30fps. */
  waveform: Uint8Array | null;
}

export interface AudioRecorderControls {
  /** Request microphone access and start recording. */
  start: () => Promise<void>;
  /** Stop recording and return the audio blob. */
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

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const startTimeRef = useRef(0);
  const resolveStopRef = useRef<((blob: Blob | null) => void) | null>(null);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      if (timerRef.current) clearInterval(timerRef.current);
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
    rafRef.current = requestAnimationFrame(updateWaveform);
  }, []);

  const start = useCallback(async () => {
    setPhase("warming");

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;

    // Set up analyser for live waveform
    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    analyserRef.current = analyser;

    // Set up MediaRecorder -- Safari only supports audio/mp4
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    ) ?? "";
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    mediaRecorderRef.current = recorder;
    chunksRef.current = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mimeType });
      chunksRef.current = [];
      resolveStopRef.current?.(blob);
      resolveStopRef.current = null;
    };

    // Wait for the recorder to actually start capturing before transitioning
    await new Promise<void>((resolve) => {
      recorder.onstart = () => resolve();
      recorder.start(1000);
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
  }, [updateWaveform]);

  const cleanup = useCallback(() => {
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

    // Enforce minimum recording duration
    const duration = Date.now() - startTimeRef.current;
    if (duration < MIN_DURATION_MS) {
      cleanup();
      return null;
    }

    return new Promise<Blob | null>((resolve) => {
      resolveStopRef.current = (blob) => {
        // Don't fully clean up yet -- stop media but keep phase for caller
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
        setWaveform(null);
        resolve(blob);
      };
      // Request any buffered data before stopping
      try { recorder.requestData(); } catch { /* not all browsers support this */ }
      recorder.stop();
    });
  }, [cleanup]);

  const cancel = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state === "recording") {
      // Clear the onstop handler so it doesn't resolve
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

  const state: AudioRecorderState = { phase, elapsed, waveform };
  const controls: AudioRecorderControls = { start, stop, cancel, setSending, setIdle };

  return [state, controls];
}
