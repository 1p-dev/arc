/**
 * Live inline dictation controller for the chat composer (T-1206).
 *
 * Bridges the browser microphone (`dictation-mic.ts`), the gateway dictation RPCs
 * (`voiceDictationApi.ts`), the edit-safe draft buffer (`dictation-buffer.ts`),
 * Auto-send silence detection (`audio-auto-submit.ts`), and spend/leak guards
 * (tab-hide shutdown, socket-drop shutdown, 5-minute hard cap).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { GatewayClient } from "@/gateway/client";
import {
  cancelVoiceDictation,
  sendVoiceDictationAudio,
  startVoiceDictation,
  stopVoiceDictation,
  subscribeVoiceDictationEvents,
  type DictationContext,
  type DictationServerEvent,
  type DictationStartResult,
} from "@/gateway/voiceDictationApi";
import { getAutoSubmitSilenceMs, type AutoSubmitSensitivity } from "@/lib/audio-auto-submit";
import {
  applyDictationFinal,
  applyDictationInterim,
  cancelDictationBuffer,
  commitDictationBuffer,
  createDictationBuffer,
  type DictationBufferState,
  type TextSelection,
} from "@/lib/dictation-buffer";
import { startDictationMic, type DictationMicHandle } from "@/lib/dictation-mic";

export type LiveDictationPhase = "idle" | "connecting" | "listening" | "stopping";

export interface LiveDictationSessionInfo {
  dictationId: string;
  mode: "live" | "chunked";
  provider: string;
  providerName: string;
  model: string;
  language?: string;
}

export interface LiveDictationState {
  phase: LiveDictationPhase;
  session: LiveDictationSessionInfo | null;
  interimRange: { start: number; end: number } | null;
  /** True when the user clicked, typed, or pasted in the box during this take with Auto send on. */
  autoSendPausedWhileEditing: boolean;
}

export interface UseLiveDictationOptions {
  gateway: GatewayClient;
  gatewayConnected: boolean;
  sessionKey?: string;
  agentId?: string;
  inputDeviceId: string;
  autoSubmitEnabled: boolean;
  autoSubmitSensitivity: AutoSubmitSensitivity;
  speakBackPending: boolean;
  /** Read current composer text + selection right before applying an update. */
  getTextAndSelection: () => { text: string; selection: TextSelection };
  /** Write updated text + restored selection into the composer input. */
  setTextAndSelection: (text: string, selection: TextSelection) => void;
  /** Trigger normal composer send (text only, no audio attachment). */
  onSubmitText: () => void;
  /** Called when tab hides while dictating so Continue listening loop also disarms. */
  onTabHiddenStop?: () => void;
  /** Optional context seeding seam (left empty for now; wired in future round). */
  getContext?: () => DictationContext | undefined;
}

export interface LiveDictationControls {
  state: LiveDictationState;
  start: () => Promise<boolean>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  /** Commit any active interim draft immediately, stop capture, and return final text. */
  commitAndStopForSend: () => string;
  /** Notify dictation that the user clicked, focused for editing, typed, or pasted in the box. */
  markUserEditing: () => void;
  /** Hot-swap the active microphone mid-dictation. */
  setInputDevice: (deviceId: string) => void;
  /** Sample live VU bar levels (0..1) directly into `bars` without React state churn. */
  sampleLevels: (bars: Float32Array) => number;
}

const SPEECH_RMS_THRESHOLD = 0.022;
const SILENCE_RMS_THRESHOLD = 0.015;
const AUTO_SEND_POLL_MS = 120;
const STOP_FLUSH_WAIT_MS = 1_500;
const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1_000;

function formatMicError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return "Microphone access denied. Check your browser permissions.";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return "No microphone was found on this device.";
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg || "Could not start live dictation.";
}

export function useLiveDictation(options: UseLiveDictationOptions): LiveDictationControls {
  const [state, setState] = useState<LiveDictationState>({
    phase: "idle",
    session: null,
    interimRange: null,
    autoSendPausedWhileEditing: false,
  });

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const phaseRef = useRef<LiveDictationPhase>("idle");
  const sessionRef = useRef<LiveDictationSessionInfo | null>(null);
  const micRef = useRef<DictationMicHandle | null>(null);
  const bufferRef = useRef<DictationBufferState | null>(null);
  const unsubscribeEventsRef = useRef<(() => void) | null>(null);
  const autoSendTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxDurationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopFlushResolverRef = useRef<(() => void) | null>(null);
  const generationRef = useRef(0);

  // Auto-send state refs (read inside interval without re-creating timers)
  const autoSendPausedRef = useRef(false);
  const speechDetectedRef = useRef(false);
  const silenceSinceRef = useRef<number | null>(null);
  const lastSampleRmsRef = useRef(0);
  const lastTranscriptAtRef = useRef(0);
  const autoSendTriggeredRef = useRef(false);

  const clearTimers = useCallback(() => {
    if (autoSendTimerRef.current) {
      clearInterval(autoSendTimerRef.current);
      autoSendTimerRef.current = null;
    }
    if (maxDurationTimerRef.current) {
      clearTimeout(maxDurationTimerRef.current);
      maxDurationTimerRef.current = null;
    }
  }, []);

  const teardownLocal = useCallback(async () => {
    clearTimers();
    unsubscribeEventsRef.current?.();
    unsubscribeEventsRef.current = null;
    const mic = micRef.current;
    micRef.current = null;
    if (mic) {
      await mic.stop().catch(() => {});
    }
    if (stopFlushResolverRef.current) {
      const resolve = stopFlushResolverRef.current;
      stopFlushResolverRef.current = null;
      resolve();
    }
  }, [clearTimers]);

  const resetToIdle = useCallback(() => {
    phaseRef.current = "idle";
    sessionRef.current = null;
    bufferRef.current = null;
    autoSendPausedRef.current = false;
    speechDetectedRef.current = false;
    silenceSinceRef.current = null;
    lastSampleRmsRef.current = 0;
    autoSendTriggeredRef.current = false;
    setState({
      phase: "idle",
      session: null,
      interimRange: null,
      autoSendPausedWhileEditing: false,
    });
  }, []);

  const markUserEditing = useCallback(() => {
    if (phaseRef.current !== "listening" && phaseRef.current !== "connecting") return;
    if (bufferRef.current) {
      bufferRef.current = { ...bufferRef.current, userEditedDuringTake: true };
    }
    if (autoSendPausedRef.current) return;
    autoSendPausedRef.current = true;
    silenceSinceRef.current = null;
    setState((prev) =>
      prev.autoSendPausedWhileEditing
        ? prev
        : { ...prev, autoSendPausedWhileEditing: true },
    );
  }, []);

  const applyEventToBuffer = useCallback((kind: "interim" | "final", text: string) => {
    const buf = bufferRef.current;
    if (!buf) return;
    const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
    const res =
      kind === "interim"
        ? applyDictationInterim(buf, currentText, selection, text)
        : applyDictationFinal(buf, currentText, selection, text);
    bufferRef.current = res.state;
    if (res.detectedUserEdit && !autoSendPausedRef.current) {
      autoSendPausedRef.current = true;
    }
    if (text.trim().length > 0) {
      speechDetectedRef.current = true;
      lastTranscriptAtRef.current = Date.now();
    }
    optionsRef.current.setTextAndSelection(res.text, res.selection);
    setState((prev) => ({
      ...prev,
      interimRange: res.interimRange,
      autoSendPausedWhileEditing: prev.autoSendPausedWhileEditing || res.detectedUserEdit,
    }));
  }, []);

  const finishStop = useCallback(
    async (opts?: { reasonToast?: string; sendAfter?: boolean }) => {
      const currentPhase = phaseRef.current;
      if (currentPhase === "idle") return;
      const activeSession = sessionRef.current;
      const gen = ++generationRef.current;

      phaseRef.current = "stopping";
      setState((prev) => ({ ...prev, phase: "stopping" }));
      clearTimers();

      // Track if server `closed` arrives before or during mic teardown so we never wait out STOP_FLUSH_WAIT_MS unnecessarily.
      let alreadyClosed = false;
      let waitClosedPromise: Promise<void> | null = null;
      if (activeSession && optionsRef.current.gatewayConnected) {
        stopFlushResolverRef.current = () => {
          alreadyClosed = true;
        };
      }

      // Stop mic first (flushes any trailing chunk in chunked mode)
      const mic = micRef.current;
      micRef.current = null;
      if (mic) {
        await mic.stop().catch(() => {});
      }

      if (generationRef.current !== gen) return;

      // Ask gateway to flush trailing interim -> final and wait briefly for `closed`
      if (activeSession && optionsRef.current.gatewayConnected && !alreadyClosed) {
        waitClosedPromise = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (stopFlushResolverRef.current === done) stopFlushResolverRef.current = null;
            resolve();
          }, STOP_FLUSH_WAIT_MS);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          stopFlushResolverRef.current = done;
        });
        void stopVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {
          stopFlushResolverRef.current?.();
          stopFlushResolverRef.current = null;
        });
        await waitClosedPromise;
      }

      if (generationRef.current !== gen) return;

      // Commit any remaining uncommitted interim span into settled text
      if (bufferRef.current) {
        const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
        const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
        optionsRef.current.setTextAndSelection(committed.text, committed.selection);
      }

      await teardownLocal();
      resetToIdle();

      if (opts?.reasonToast) {
        toast.info(opts.reasonToast);
      }
      if (opts?.sendAfter) {
        const { text } = optionsRef.current.getTextAndSelection();
        if (text.trim().length > 0) {
          optionsRef.current.onSubmitText();
        }
      }
    },
    [clearTimers, resetToIdle, teardownLocal],
  );

  const stop = useCallback(async () => {
    await finishStop();
  }, [finishStop]);

  const cancel = useCallback(async () => {
    if (phaseRef.current === "idle") return;
    generationRef.current++;
    const activeSession = sessionRef.current;

    if (bufferRef.current) {
      const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
      const cancelled = cancelDictationBuffer(bufferRef.current, currentText, selection);
      optionsRef.current.setTextAndSelection(cancelled.text, cancelled.selection);
    }

    await teardownLocal();
    resetToIdle();

    if (activeSession && optionsRef.current.gatewayConnected) {
      void cancelVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {});
    }
  }, [resetToIdle, teardownLocal]);

  const commitAndStopForSend = useCallback((): string => {
    if (phaseRef.current === "idle") {
      return optionsRef.current.getTextAndSelection().text;
    }
    generationRef.current++;
    const activeSession = sessionRef.current;
    let finalText = optionsRef.current.getTextAndSelection().text;

    if (bufferRef.current) {
      const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
      const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
      finalText = committed.text;
      optionsRef.current.setTextAndSelection(committed.text, committed.selection);
    }

    void teardownLocal();
    resetToIdle();

    if (activeSession && optionsRef.current.gatewayConnected) {
      void stopVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {});
    }
    return finalText;
  }, [resetToIdle, teardownLocal]);

  const start = useCallback(async (): Promise<boolean> => {
    if (phaseRef.current !== "idle") return false;
    if (!optionsRef.current.gatewayConnected) {
      toast.error("Not connected to the gateway — try again in a moment.");
      return false;
    }

    const gen = ++generationRef.current;
    phaseRef.current = "connecting";
    autoSendPausedRef.current = false;
    speechDetectedRef.current = false;
    silenceSinceRef.current = null;
    autoSendTriggeredRef.current = false;
    lastTranscriptAtRef.current = Date.now();

    const { text: initialText, selection: initialSelection } = optionsRef.current.getTextAndSelection();
    bufferRef.current = createDictationBuffer(initialText, initialSelection);
    setState({
      phase: "connecting",
      session: null,
      interimRange: null,
      autoSendPausedWhileEditing: false,
    });

    let started: DictationStartResult | null = null;
    try {
      started = await startVoiceDictation(optionsRef.current.gateway, {
        sessionKey: optionsRef.current.sessionKey,
        agentId: optionsRef.current.agentId,
        sampleRate: 16_000,
        context: optionsRef.current.getContext?.(),
      });
      if (generationRef.current !== gen) {
        void cancelVoiceDictation(optionsRef.current.gateway, started.dictationId).catch(() => {});
        return false;
      }

      const info: LiveDictationSessionInfo = {
        dictationId: started.dictationId,
        mode: started.mode,
        provider: started.provider,
        providerName: started.providerName,
        model: started.model,
        language: started.language,
      };
      sessionRef.current = info;

      const handleServerEvent = (event: DictationServerEvent) => {
        if (event.dictationId !== info.dictationId) return;
        if (event.kind === "interim") {
          applyEventToBuffer("interim", event.text);
          return;
        }
        if (event.kind === "final") {
          applyEventToBuffer("final", event.text);
          return;
        }
        if (event.kind === "error") {
          if (event.fatal) {
            toast.error(`${event.message} Your text is kept.`);
            void finishStop();
          } else {
            toast.warning(event.message);
          }
          return;
        }
        if (event.kind === "closed") {
          if (stopFlushResolverRef.current) {
            const resolve = stopFlushResolverRef.current;
            stopFlushResolverRef.current = null;
            resolve();
            return;
          }
          if (phaseRef.current === "listening" || phaseRef.current === "connecting") {
            const notice =
              event.reason === "max_duration"
                ? "Dictation reached the 5-minute limit — your text is kept."
                : event.reason === "upstream_closed"
                  ? "Transcriber disconnected — your text is kept."
                  : undefined;
            if (bufferRef.current) {
              const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
              const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
              optionsRef.current.setTextAndSelection(committed.text, committed.selection);
            }
            void teardownLocal();
            resetToIdle();
            if (notice) toast.info(notice);
          }
        }
      };

      unsubscribeEventsRef.current = subscribeVoiceDictationEvents(
        optionsRef.current.gateway,
        handleServerEvent,
      );

      const mic = await startDictationMic({
        mode: started.mode,
        deviceId: optionsRef.current.inputDeviceId || undefined,
        chunkMs: started.chunkMs,
        onPcm16: (audioBase64) => {
          if (phaseRef.current !== "listening" || sessionRef.current?.dictationId !== info.dictationId) return;
          void sendVoiceDictationAudio(optionsRef.current.gateway, {
            dictationId: info.dictationId,
            audioBase64,
          }).catch(() => {
            // Fatal errors arrive via server event or gateway disconnect.
          });
        },
        onChunk: (audioBase64, mimeType) => {
          if (sessionRef.current?.dictationId !== info.dictationId) return;
          void sendVoiceDictationAudio(optionsRef.current.gateway, {
            dictationId: info.dictationId,
            audioBase64,
            mimeType,
          }).catch(() => {});
        },
      });

      if (generationRef.current !== gen) {
        await mic.stop().catch(() => {});
        void cancelVoiceDictation(optionsRef.current.gateway, info.dictationId).catch(() => {});
        return false;
      }

      micRef.current = mic;
      phaseRef.current = "listening";
      setState({
        phase: "listening",
        session: info,
        interimRange: null,
        autoSendPausedWhileEditing: autoSendPausedRef.current,
      });

      // Spend safety: client-side backup hard cap matching server maxDurationMs (5 min).
      const capMs = Math.max(10_000, started.maxDurationMs || DEFAULT_MAX_DURATION_MS);
      maxDurationTimerRef.current = setTimeout(() => {
        if (phaseRef.current === "listening") {
          void finishStop({
            reasonToast: "Dictation reached the 5-minute limit — your text is kept.",
          });
        }
      }, capMs);

      // Auto-send silence detection loop (honours Patient / Balanced / Quick, pauses on user edit).
      autoSendTimerRef.current = setInterval(() => {
        if (phaseRef.current !== "listening" || autoSendTriggeredRef.current) return;
        const opts = optionsRef.current;
        if (!opts.autoSubmitEnabled || opts.speakBackPending || autoSendPausedRef.current) {
          silenceSinceRef.current = null;
          return;
        }
        const rms = lastSampleRmsRef.current;
        const now = Date.now();
        if (rms >= SPEECH_RMS_THRESHOLD) {
          speechDetectedRef.current = true;
          silenceSinceRef.current = null;
          return;
        }
        if (!speechDetectedRef.current) return;
        if (rms < SILENCE_RMS_THRESHOLD) {
          if (silenceSinceRef.current === null) {
            silenceSinceRef.current = now;
            return;
          }
          const requiredSilenceMs = getAutoSubmitSilenceMs(opts.autoSubmitSensitivity);
          // Wait until both microphone silence and transcript quiet exceed the chosen pause.
          const silentFor = now - silenceSinceRef.current;
          const quietTranscriptFor = now - lastTranscriptAtRef.current;
          if (silentFor >= requiredSilenceMs && quietTranscriptFor >= Math.min(requiredSilenceMs, 900)) {
            const { text } = opts.getTextAndSelection();
            if (text.trim().length > 0) {
              autoSendTriggeredRef.current = true;
              void finishStop({ sendAfter: true });
            }
          }
        } else {
          silenceSinceRef.current = null;
        }
      }, AUTO_SEND_POLL_MS);

      return true;
    } catch (err) {
      if (started) {
        void cancelVoiceDictation(optionsRef.current.gateway, started.dictationId).catch(() => {});
      }
      await teardownLocal();
      resetToIdle();
      toast.error(formatMicError(err));
      return false;
    }
  }, [applyEventToBuffer, finishStop, resetToIdle, teardownLocal]);

  // Spend safety: close stream & disarm hands-free loop whenever the tab hides.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!document.hidden) return;
      if (phaseRef.current === "listening" || phaseRef.current === "connecting") {
        optionsRef.current.onTabHiddenStop?.();
        void finishStop();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [finishStop]);

  // Spend safety: tear down mic cleanly if the gateway WebSocket drops mid-dictation.
  useEffect(() => {
    if (options.gatewayConnected) return;
    if (phaseRef.current === "listening" || phaseRef.current === "connecting") {
      if (bufferRef.current) {
        const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
        const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
        optionsRef.current.setTextAndSelection(committed.text, committed.selection);
      }
      void teardownLocal();
      resetToIdle();
      toast.error("Connection lost — kept your dictated text.");
    }
  }, [options.gatewayConnected, resetToIdle, teardownLocal]);

  // Clean up mic & gateway stream on unmount.
  useEffect(() => {
    return () => {
      const activeSession = sessionRef.current;
      void teardownLocal();
      if (activeSession && optionsRef.current.gatewayConnected) {
        void cancelVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {});
      }
    };
  }, [teardownLocal]);

  const setInputDevice = useCallback((deviceId: string) => {
    micRef.current?.setInputDevice(deviceId);
  }, []);

  const sampleLevels = useCallback((bars: Float32Array): number => {
    const mic = micRef.current;
    if (!mic) {
      bars.fill(0.16);
      lastSampleRmsRef.current = 0;
      return 0;
    }
    const rms = mic.sampleLevels(bars);
    lastSampleRmsRef.current = rms;
    return rms;
  }, []);

  return {
    state,
    start,
    stop,
    cancel,
    commitAndStopForSend,
    markUserEditing,
    setInputDevice,
    sampleLevels,
  };
}
