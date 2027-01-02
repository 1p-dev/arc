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
  isAutoSendEligibleTranscript,
  reconcileUserEdit,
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
  /** True when this take was started automatically by the Continue listening loop. */
  rearmed: boolean;
  /** True during the visible "Sending…" countdown before a rearmed take auto-sends. */
  autoSendCountdownActive: boolean;
}

export interface UseLiveDictationOptions {
  gateway: GatewayClient;
  gatewayConnected: boolean;
  sessionKey?: string;
  agentId?: string;
  /** The pool picked for a chat that has not started, so its dictation is paid as the chat will be. */
  newChatPoolId?: string;
  /** The project a chat that has not started will be filed under. */
  newChatProjectId?: string;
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
  /** Called when a rearmed hands-free take sees no speech for 8 s and stops itself. */
  onRearmIdleStop?: () => void;
  /** Called when dictation stops due to the 5-minute max_duration limit so the composer shows a clear notice. */
  onMaxDurationStop?: () => void;
  /** Optional context seeding seam (left empty for now; wired in future round). */
  getContext?: () => DictationContext | undefined;
}

export interface LiveDictationControls {
  state: LiveDictationState;
  start: (opts?: { rearmed?: boolean }) => Promise<boolean>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  /** Cancel an active "Sending…" countdown, stop listening, and keep the text in the box. */
  cancelAutoSendCountdown: () => void;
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
const CHUNKED_STOP_FLUSH_WAIT_MS = 10_000;
const NO_WORDS_SIGN_MAX_SILENCE_MS = 5_000;
const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1_000;
export const REARM_IDLE_STOP_MS = 8_000;
const REARM_COUNTDOWN_TRIGGER_SILENCE_MS = 650;
/** Bounded pre-open PCM16 queue cap (~10 s at 64 ms/frame); drops oldest beyond cap, never newest. */
export const MAX_PRE_OPEN_PCM_FRAMES = 156;
/** Pace queued pre-open PCM16 frames over the gateway WS so a slow connect never bursts dozens of RPCs in one tick. */
export const LIVE_FLUSH_PACE_MS = 25;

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
    rearmed: false,
    autoSendCountdownActive: false,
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
  const rearmIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopFlushResolverRef = useRef<(() => void) | null>(null);
  const generationRef = useRef(0);
  const liveSendQueueRef = useRef<string[]>([]);
  const liveFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLiveSendAtRef = useRef(0);

  // Auto-send & hands-free state refs (read inside interval without re-creating timers)
  const isRearmedRef = useRef(false);
  const autoSendPausedRef = useRef(false);
  const countdownActiveRef = useRef(false);
  const speechDetectedRef = useRef(false);
  const silenceSinceRef = useRef<number | null>(null);
  const lastSampleRmsRef = useRef(0);
  const lastTranscriptAtRef = useRef(0);
  const autoSendTriggeredRef = useRef(false);
  const pendingAutoSendRef = useRef(false);
  const prevSessionKeyRef = useRef(options.sessionKey);

  const clearCountdown = useCallback(() => {
    if (countdownTimerRef.current) {
      clearTimeout(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (countdownActiveRef.current) {
      countdownActiveRef.current = false;
      setState((prev) =>
        prev.autoSendCountdownActive ? { ...prev, autoSendCountdownActive: false } : prev,
      );
    }
  }, []);

  const clearRearmIdleTimer = useCallback(() => {
    if (rearmIdleTimerRef.current) {
      clearTimeout(rearmIdleTimerRef.current);
      rearmIdleTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback((keepCountdown = false) => {
    if (autoSendTimerRef.current) {
      clearInterval(autoSendTimerRef.current);
      autoSendTimerRef.current = null;
    }
    if (maxDurationTimerRef.current) {
      clearTimeout(maxDurationTimerRef.current);
      maxDurationTimerRef.current = null;
    }
    clearRearmIdleTimer();
    if (!keepCountdown) clearCountdown();
  }, [clearCountdown, clearRearmIdleTimer]);

  const clearLiveSendQueue = useCallback(() => {
    if (liveFlushTimerRef.current) {
      clearTimeout(liveFlushTimerRef.current);
      liveFlushTimerRef.current = null;
    }
    liveSendQueueRef.current.length = 0;
    lastLiveSendAtRef.current = 0;
  }, []);

  const sendOneQueuedLiveFrame = useCallback(
    (dictationId: string, gen: number) => {
      liveFlushTimerRef.current = null;
      if (
        generationRef.current !== gen ||
        phaseRef.current !== "listening" ||
        sessionRef.current?.dictationId !== dictationId ||
        sessionRef.current?.mode !== "live"
      ) {
        clearLiveSendQueue();
        return;
      }
      const next = liveSendQueueRef.current.shift();
      if (!next) return;
      lastLiveSendAtRef.current = Date.now();
      void sendVoiceDictationAudio(optionsRef.current.gateway, {
        dictationId,
        audioBase64: next,
      }).catch(() => {
        // Fatal errors arrive via server event or gateway disconnect.
      });
      if (liveSendQueueRef.current.length > 0) {
        liveFlushTimerRef.current = setTimeout(() => {
          sendOneQueuedLiveFrame(dictationId, gen);
        }, LIVE_FLUSH_PACE_MS);
      }
    },
    [clearLiveSendQueue],
  );

  const teardownLocal = useCallback(
    async (opts?: { discard?: boolean; invalidate?: boolean }) => {
      if (opts?.invalidate) {
        generationRef.current++;
      }
      clearTimers();
      clearLiveSendQueue();
      unsubscribeEventsRef.current?.();
      unsubscribeEventsRef.current = null;
      const mic = micRef.current;
      micRef.current = null;
      if (mic) {
        await mic.stop(opts?.discard ? { discard: true } : undefined).catch(() => {});
      }
      if (stopFlushResolverRef.current) {
        const resolve = stopFlushResolverRef.current;
        stopFlushResolverRef.current = null;
        resolve();
      }
    },
    [clearLiveSendQueue, clearTimers],
  );

  const resetToIdle = useCallback(() => {
    phaseRef.current = "idle";
    sessionRef.current = null;
    bufferRef.current = null;
    isRearmedRef.current = false;
    autoSendPausedRef.current = false;
    countdownActiveRef.current = false;
    speechDetectedRef.current = false;
    silenceSinceRef.current = null;
    lastSampleRmsRef.current = 0;
    autoSendTriggeredRef.current = false;
    pendingAutoSendRef.current = false;
    setState({
      phase: "idle",
      session: null,
      interimRange: null,
      autoSendPausedWhileEditing: false,
      rearmed: false,
      autoSendCountdownActive: false,
    });
  }, []);

  const detachEditedInterim = useCallback((sendReset: boolean): boolean => {
    const buf = bufferRef.current;
    const active = sessionRef.current;
    if (!buf || buf.interimLength === 0 || active?.mode !== "chunked") return false;
    const { text, selection } = optionsRef.current.getTextAndSelection();
    const rec = reconcileUserEdit(buf, text, selection);
    if (!rec.detachedInterim) return false;
    const oldDraftEnd = buf.anchorStart + buf.interimLength + (text.length - buf.lastWrittenText.length);
    bufferRef.current = { ...rec.state, anchorStart: Math.min(text.length, Math.max(rec.state.anchorStart, oldDraftEnd)) };
    autoSendPausedRef.current = true;
    setState((prev) => ({ ...prev, interimRange: null, autoSendPausedWhileEditing: true }));
    if (sendReset && optionsRef.current.gatewayConnected) {
      void sendVoiceDictationAudio(optionsRef.current.gateway, {
        dictationId: active.dictationId,
        audioBase64: "",
        resetBuffer: true,
      }).catch(() => {});
    }
    return true;
  }, []);

  const markUserEditing = useCallback(() => {
    if (phaseRef.current === "idle") return;
    pendingAutoSendRef.current = false;
    if (!detachEditedInterim(true)) setTimeout(() => void detachEditedInterim(true), 0);
    if (bufferRef.current) {
      bufferRef.current = { ...bufferRef.current, userEditedDuringTake: true };
    }
    clearCountdown();
    clearRearmIdleTimer();
    if (autoSendPausedRef.current) return;
    autoSendPausedRef.current = true;
    silenceSinceRef.current = null;
    setState((prev) =>
      prev.autoSendPausedWhileEditing && !prev.autoSendCountdownActive
        ? prev
        : { ...prev, autoSendPausedWhileEditing: true, autoSendCountdownActive: false },
    );
  }, [clearCountdown, clearRearmIdleTimer, detachEditedInterim]);

  const applyEventToBuffer = useCallback((kind: "interim" | "final", rawText: string) => {
    detachEditedInterim(true);
    const buf = bufferRef.current;
    if (!buf) return;
    const text = rawText.replace(/\r\n?/g, "\n");
    const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
    const res =
      kind === "interim"
        ? applyDictationInterim(buf, currentText, selection, text)
        : applyDictationFinal(buf, currentText, selection, text);
    bufferRef.current = res.state;
    if (res.detectedUserEdit && !autoSendPausedRef.current) {
      autoSendPausedRef.current = true;
    }
    if (text.trim().length > 0 && res.text !== currentText) {
      speechDetectedRef.current = true;
      lastTranscriptAtRef.current = Date.now();
      clearRearmIdleTimer();
      if (
        !pendingAutoSendRef.current &&
        (isRearmedRef.current || !isAutoSendEligibleTranscript(res.text))
      ) {
        clearCountdown();
      } else if (
        phaseRef.current === "listening" &&
        !isRearmedRef.current &&
        !countdownActiveRef.current &&
        optionsRef.current.autoSubmitEnabled &&
        !optionsRef.current.speakBackPending &&
        !autoSendPausedRef.current &&
        silenceSinceRef.current !== null &&
        Date.now() - silenceSinceRef.current >= REARM_COUNTDOWN_TRIGGER_SILENCE_MS
      ) {
        countdownActiveRef.current = true;
        setState((prev) => ({ ...prev, autoSendCountdownActive: true }));
      }
    }
    optionsRef.current.setTextAndSelection(res.text, res.selection);
    setState((prev) => ({
      ...prev,
      interimRange: res.interimRange,
      autoSendPausedWhileEditing: prev.autoSendPausedWhileEditing || res.detectedUserEdit,
    }));
  }, [clearCountdown, clearRearmIdleTimer, detachEditedInterim]);

  const finishStop = useCallback(
    async (opts?: { reasonToast?: string; sendAfter?: boolean }) => {
      const currentPhase = phaseRef.current;
      if (currentPhase === "idle") return;
      if (currentPhase === "stopping") {
        pendingAutoSendRef.current = false;
        clearCountdown();
        return;
      }
      const activeSession = sessionRef.current;
      const gen = ++generationRef.current;

      pendingAutoSendRef.current = Boolean(opts?.sendAfter);
      phaseRef.current = "stopping";
      setState((prev) => ({ ...prev, phase: "stopping" }));
      clearTimers(Boolean(opts?.sendAfter));

      // Track if server `closed` arrives before or during mic teardown so we never wait out STOP_FLUSH_WAIT_MS unnecessarily.
      let alreadyClosed = false;
      let waitClosedPromise: Promise<void> | null = null;
      if (activeSession && optionsRef.current.gatewayConnected) {
        stopFlushResolverRef.current = () => {
          alreadyClosed = true;
        };
      }

      // Stop mic first (flushes any trailing chunk in chunked mode; discards if never finished connecting)
      const mic = micRef.current;
      micRef.current = null;
      if (mic) {
        await mic.stop(!activeSession ? { discard: true } : undefined).catch(() => {});
      }

      if (generationRef.current !== gen) {
        clearLiveSendQueue();
        return;
      }

      // Drain any remaining queued live frames before telling the gateway to commit and stop.
      if (activeSession?.mode === "live" && optionsRef.current.gatewayConnected && !alreadyClosed) {
        if (liveFlushTimerRef.current) {
          clearTimeout(liveFlushTimerRef.current);
          liveFlushTimerRef.current = null;
        }
        const pending = liveSendQueueRef.current.splice(0, liveSendQueueRef.current.length);
        for (const audioBase64 of pending) {
          if (generationRef.current !== gen || alreadyClosed) break;
          await sendVoiceDictationAudio(optionsRef.current.gateway, {
            dictationId: activeSession.dictationId,
            audioBase64,
          }).catch(() => {});
        }
      } else {
        clearLiveSendQueue();
      }

      if (generationRef.current !== gen) return;

      // Ask gateway to flush trailing interim -> final and wait briefly for `closed`
      if (activeSession && optionsRef.current.gatewayConnected && !alreadyClosed) {
        const flushWaitMs =
          activeSession.mode === "chunked" && !pendingAutoSendRef.current
            ? CHUNKED_STOP_FLUSH_WAIT_MS
            : STOP_FLUSH_WAIT_MS;
        waitClosedPromise = new Promise<void>((resolve) => {
          const finish = () => {
            if (stopFlushResolverRef.current === done) stopFlushResolverRef.current = null;
            resolve();
          };
          let timer = setTimeout(() => {
            if (activeSession.mode === "chunked" && flushWaitMs === STOP_FLUSH_WAIT_MS) {
              if (!isRearmedRef.current && pendingAutoSendRef.current) {
                pendingAutoSendRef.current = false;
                clearCountdown();
                optionsRef.current.onRearmIdleStop?.();
              }
              if (!pendingAutoSendRef.current) {
                timer = setTimeout(finish, CHUNKED_STOP_FLUSH_WAIT_MS - STOP_FLUSH_WAIT_MS);
                return;
              }
            }
            finish();
          }, flushWaitMs);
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
      const shouldSend = pendingAutoSendRef.current;
      resetToIdle();

      if (opts?.reasonToast) {
        toast.info(opts.reasonToast);
      }
      if (shouldSend) {
        const { text } = optionsRef.current.getTextAndSelection();
        if (text.trim().length > 0) {
          optionsRef.current.onSubmitText();
        }
      }
    },
    [clearCountdown, clearLiveSendQueue, clearTimers, resetToIdle, teardownLocal],
  );

  const stop = useCallback(async () => {
    await finishStop();
  }, [finishStop]);

  const cancelAutoSendCountdown = useCallback(() => {
    clearCountdown();
    autoSendPausedRef.current = true;
    silenceSinceRef.current = null;
    void finishStop();
  }, [clearCountdown, finishStop]);

  const cancel = useCallback(async () => {
    if (phaseRef.current === "idle") return;
    generationRef.current++;
    const activeSession = sessionRef.current;
    clearLiveSendQueue();

    if (bufferRef.current) {
      const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
      const cancelled = cancelDictationBuffer(bufferRef.current, currentText, selection);
      optionsRef.current.setTextAndSelection(cancelled.text, cancelled.selection);
    }

    await teardownLocal({ discard: true });
    resetToIdle();

    if (activeSession && optionsRef.current.gatewayConnected) {
      void cancelVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {});
    }
  }, [clearLiveSendQueue, resetToIdle, teardownLocal]);

  const commitAndStopForSend = useCallback((): string => {
    if (phaseRef.current === "idle") {
      return optionsRef.current.getTextAndSelection().text;
    }
    generationRef.current++;
    const activeSession = sessionRef.current;
    clearLiveSendQueue();
    let finalText = optionsRef.current.getTextAndSelection().text;

    if (bufferRef.current) {
      const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
      const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
      finalText = committed.text;
      optionsRef.current.setTextAndSelection(committed.text, committed.selection);
    }

    void teardownLocal({ discard: !activeSession });
    resetToIdle();

    if (activeSession && optionsRef.current.gatewayConnected) {
      void stopVoiceDictation(optionsRef.current.gateway, activeSession.dictationId).catch(() => {});
    }
    return finalText;
  }, [clearLiveSendQueue, resetToIdle, teardownLocal]);

  const start = useCallback(async (startOpts?: { rearmed?: boolean }): Promise<boolean> => {
    if (phaseRef.current !== "idle") return false;
    if (!optionsRef.current.gatewayConnected) {
      toast.error("Not connected to the gateway — try again in a moment.");
      return false;
    }

    const rearmed = startOpts?.rearmed === true;
    const gen = ++generationRef.current;
    clearLiveSendQueue();
    phaseRef.current = "connecting";
    isRearmedRef.current = rearmed;
    autoSendPausedRef.current = false;
    countdownActiveRef.current = false;
    speechDetectedRef.current = false;
    silenceSinceRef.current = null;
    autoSendTriggeredRef.current = false;
    pendingAutoSendRef.current = false;
    lastTranscriptAtRef.current = Date.now();

    const { text: initialText, selection: initialSelection } = optionsRef.current.getTextAndSelection();
    bufferRef.current = createDictationBuffer(initialText, initialSelection);
    setState({
      phase: "connecting",
      session: null,
      interimRange: null,
      autoSendPausedWhileEditing: false,
      rearmed,
      autoSendCountdownActive: false,
    });

    let started: DictationStartResult | null = null;
    try {
      // Open the microphone on click in parallel with `voice.dictation.start` so speech
      // spoken during the gateway/provider handshake is buffered instead of lost.
      const serverPromise = startVoiceDictation(optionsRef.current.gateway, {
        sessionKey: optionsRef.current.sessionKey,
        agentId: optionsRef.current.agentId,
        sampleRate: 16_000,
        context: optionsRef.current.getContext?.(),
        poolId: optionsRef.current.newChatPoolId,
        projectId: optionsRef.current.newChatProjectId,
      });

      const micPromise = startDictationMic({
        mode: "auto",
        deviceId: optionsRef.current.inputDeviceId || undefined,
        onPcm16: (audioBase64) => {
          if (phaseRef.current === "connecting") {
            if (generationRef.current !== gen) return;
            liveSendQueueRef.current.push(audioBase64);
            while (liveSendQueueRef.current.length > MAX_PRE_OPEN_PCM_FRAMES) {
              liveSendQueueRef.current.shift();
            }
            return;
          }
          const active = sessionRef.current;
          if (
            generationRef.current !== gen ||
            phaseRef.current !== "listening" ||
            !active ||
            active.mode !== "live"
          ) {
            return;
          }
          const now = Date.now();
          const elapsed = now - lastLiveSendAtRef.current;
          if (
            liveSendQueueRef.current.length > 0 ||
            liveFlushTimerRef.current !== null ||
            elapsed < LIVE_FLUSH_PACE_MS
          ) {
            liveSendQueueRef.current.push(audioBase64);
            while (liveSendQueueRef.current.length > MAX_PRE_OPEN_PCM_FRAMES) {
              liveSendQueueRef.current.shift();
            }
            if (liveFlushTimerRef.current === null) {
              const delay = Math.max(0, LIVE_FLUSH_PACE_MS - elapsed);
              liveFlushTimerRef.current = setTimeout(() => {
                sendOneQueuedLiveFrame(active.dictationId, gen);
              }, delay);
            }
            return;
          }
          lastLiveSendAtRef.current = now;
          void sendVoiceDictationAudio(optionsRef.current.gateway, {
            dictationId: active.dictationId,
            audioBase64,
          }).catch(() => {
            // Fatal errors arrive via server event or gateway disconnect.
          });
        },
        onChunk: (audioBase64, mimeType) => {
          const active = sessionRef.current;
          if (!active || active.mode !== "chunked") return;
          const resetBuffer = detachEditedInterim(false);
          void sendVoiceDictationAudio(optionsRef.current.gateway, {
            dictationId: active.dictationId,
            audioBase64,
            mimeType,
            ...(resetBuffer ? { resetBuffer: true } : {}),
          }).catch(() => {});
        },
      }).then((openedMic) => {
        if (generationRef.current !== gen) {
          void openedMic.stop({ discard: true }).catch(() => {});
          return null;
        }
        micRef.current = openedMic;
        return openedMic;
      });

      const [serverResult, micResult] = await Promise.allSettled([serverPromise, micPromise]);

      if (serverResult.status === "fulfilled") {
        started = serverResult.value;
      }

      if (generationRef.current !== gen) {
        clearLiveSendQueue();
        if (micResult.status === "fulfilled" && micResult.value) {
          await micResult.value.stop({ discard: true }).catch(() => {});
        }
        if (started) {
          void cancelVoiceDictation(optionsRef.current.gateway, started.dictationId).catch(() => {});
        }
        return false;
      }

      if (serverResult.status === "rejected") {
        throw serverResult.reason;
      }
      if (micResult.status === "rejected") {
        throw micResult.reason;
      }
      const mic = micResult.value;
      if (!started || !mic) {
        clearLiveSendQueue();
        if (started) {
          void cancelVoiceDictation(optionsRef.current.gateway, started.dictationId).catch(() => {});
        }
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
        if (event.kind === "provider_changed") {
          const moved: LiveDictationSessionInfo = {
            ...info,
            provider: event.provider,
            providerName: event.providerName,
            model: event.model,
          };
          if (sessionRef.current?.dictationId === info.dictationId) sessionRef.current = moved;
          // The failed transcriber's draft words will be heard again from the replayed audio: drop them now.
          applyEventToBuffer("interim", "");
          setState((prev) =>
            prev.session?.dictationId === info.dictationId ? { ...prev, session: moved } : prev,
          );
          toast.info(event.message);
          return;
        }
        if (event.kind === "error") {
          if (event.fatal) {
            clearLiveSendQueue();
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
            if (event.reason === "max_duration") {
              optionsRef.current.onMaxDurationStop?.();
            }
            if (notice) toast.info(notice);
          }
        }
      };

      unsubscribeEventsRef.current = subscribeVoiceDictationEvents(
        optionsRef.current.gateway,
        handleServerEvent,
      );

      micRef.current = mic;
      phaseRef.current = "listening";
      setState({
        phase: "listening",
        session: info,
        interimRange: null,
        autoSendPausedWhileEditing: autoSendPausedRef.current,
        rearmed,
        autoSendCountdownActive: false,
      });

      if (started.mode === "live") {
        mic.selectMode?.("live");
        if (liveSendQueueRef.current.length > 0) {
          sendOneQueuedLiveFrame(info.dictationId, gen);
        }
      } else {
        clearLiveSendQueue();
        mic.selectMode?.("chunked", { chunkMs: started.chunkMs });
      }

      // Hands-free Rule 1: after an automatic rearm, if no speech starts within 8 s,
      // stop the loop and return to idle so room noise does not keep a paid mic open.
      if (rearmed) {
        rearmIdleTimerRef.current = setTimeout(() => {
          if (phaseRef.current === "listening" && !speechDetectedRef.current) {
            optionsRef.current.onRearmIdleStop?.();
            void finishStop();
          }
        }, REARM_IDLE_STOP_MS);
      }

      // Spend safety: client-side backup hard cap matching server maxDurationMs (5 min).
      const capMs = Math.max(10_000, started.maxDurationMs || DEFAULT_MAX_DURATION_MS);
      maxDurationTimerRef.current = setTimeout(() => {
        if (phaseRef.current === "listening") {
          optionsRef.current.onMaxDurationStop?.();
          void finishStop({
            reasonToast: "Dictation reached the 5-minute limit — your text is kept.",
          });
        }
      }, capMs);

      // Auto-send silence detection loop (honours Patient / Balanced / Quick, pauses on user edit,
      // rejects near-empty/non-speech takes, and shows a visible "Sending…" countdown on rearmed takes).
      autoSendTimerRef.current = setInterval(() => {
        if (phaseRef.current !== "listening" || autoSendTriggeredRef.current) return;
        const opts = optionsRef.current;
        if (!opts.autoSubmitEnabled || opts.speakBackPending || autoSendPausedRef.current) {
          silenceSinceRef.current = null;
          clearCountdown();
          return;
        }
        const rms = lastSampleRmsRef.current;
        const now = Date.now();
        if (rms >= SPEECH_RMS_THRESHOLD) {
          speechDetectedRef.current = true;
          clearRearmIdleTimer();
          clearCountdown();
          silenceSinceRef.current = null;
          return;
        }
        if (!speechDetectedRef.current) return;
        if (isRearmedRef.current && countdownActiveRef.current) return;
        if (rms < SILENCE_RMS_THRESHOLD) {
          if (silenceSinceRef.current === null) {
            silenceSinceRef.current = now;
            return;
          }
          const requiredSilenceMs = getAutoSubmitSilenceMs(opts.autoSubmitSensitivity);
          const silentFor = now - silenceSinceRef.current;
          const quietTranscriptFor = now - lastTranscriptAtRef.current;
          const { text } = opts.getTextAndSelection();

          if (isRearmedRef.current) {
            // Hands-free Rule 3: once speech pauses briefly on a rearmed take, show a visible
            // "Sending…" countdown for the full chosen pause duration (tappable to cancel).
            if (silentFor >= REARM_COUNTDOWN_TRIGGER_SILENCE_MS && quietTranscriptFor >= REARM_COUNTDOWN_TRIGGER_SILENCE_MS) {
              if (!isAutoSendEligibleTranscript(text)) {
                // Non-speech or <3 real words: stop listening and keep text in box without auto-sending.
                autoSendTriggeredRef.current = true;
                void finishStop();
                return;
              }
              countdownActiveRef.current = true;
              setState((prev) => ({ ...prev, autoSendCountdownActive: true }));
              countdownTimerRef.current = setTimeout(() => {
                countdownTimerRef.current = null;
                if (phaseRef.current !== "listening" || autoSendPausedRef.current) return;
                const latest = optionsRef.current.getTextAndSelection().text;
                autoSendTriggeredRef.current = true;
                void finishStop({ sendAfter: isAutoSendEligibleTranscript(latest) });
              }, requiredSilenceMs);
            }
          } else {
            if (silentFor >= requiredSilenceMs && quietTranscriptFor >= Math.min(requiredSilenceMs, 900)) {
              if (!text.trim()) {
                if (silentFor >= NO_WORDS_SIGN_MAX_SILENCE_MS) clearCountdown();
                return;
              }
              autoSendTriggeredRef.current = true;
              if (!isAutoSendEligibleTranscript(text)) {
                // Non-speech or <3 real words: keep text in box, do not auto-send.
                void finishStop();
                return;
              }
              void finishStop({ sendAfter: true });
              return;
            }
            const showSign =
              silentFor >= REARM_COUNTDOWN_TRIGGER_SILENCE_MS &&
              (text.trim() ? isAutoSendEligibleTranscript(text) : silentFor < NO_WORDS_SIGN_MAX_SILENCE_MS);
            if (showSign && !countdownActiveRef.current) {
              countdownActiveRef.current = true;
              setState((prev) => ({ ...prev, autoSendCountdownActive: true }));
            } else if (!showSign) {
              clearCountdown();
            }
          }
        } else {
          silenceSinceRef.current = null;
          clearCountdown();
        }
      }, AUTO_SEND_POLL_MS);

      return true;
    } catch (err) {
      clearLiveSendQueue();
      if (started) {
        void cancelVoiceDictation(optionsRef.current.gateway, started.dictationId).catch(() => {});
      }
      await teardownLocal({ discard: true });
      resetToIdle();
      toast.error(formatMicError(err));
      return false;
    }
  }, [
    applyEventToBuffer,
    clearCountdown,
    clearLiveSendQueue,
    clearRearmIdleTimer,
    detachEditedInterim,
    finishStop,
    resetToIdle,
    sendOneQueuedLiveFrame,
    teardownLocal,
  ]);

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
    if (phaseRef.current !== "idle") {
      generationRef.current++;
      if (bufferRef.current) {
        const { text: currentText, selection } = optionsRef.current.getTextAndSelection();
        const committed = commitDictationBuffer(bufferRef.current, currentText, selection);
        optionsRef.current.setTextAndSelection(committed.text, committed.selection);
      }
      void teardownLocal({ discard: true });
      resetToIdle();
      toast.error("Connection lost — kept your dictated text.");
    }
  }, [options.gatewayConnected, resetToIdle, teardownLocal]);

  useEffect(() => {
    if (prevSessionKeyRef.current === options.sessionKey) return;
    prevSessionKeyRef.current = options.sessionKey;
    if (phaseRef.current !== "stopping") return;
    const active = sessionRef.current;
    void teardownLocal({ discard: true, invalidate: true });
    resetToIdle();
    if (active && optionsRef.current.gatewayConnected) {
      void cancelVoiceDictation(optionsRef.current.gateway, active.dictationId).catch(() => {});
    }
  }, [options.sessionKey, resetToIdle, teardownLocal]);

  // Clean up mic & gateway stream on unmount.
  useEffect(() => {
    return () => {
      const activeSession = sessionRef.current;
      void teardownLocal({ discard: true, invalidate: true });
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
    cancelAutoSendCountdown,
    commitAndStopForSend,
    markUserEditing,
    setInputDevice,
    sampleLevels,
  };
}
