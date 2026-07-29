/** Compact recorder row that replaces the composer's normal bottom controls. */

import { useCallback, useEffect, useRef } from "react";
import { ArrowUp, Loader2, Pause, Play, Trash2 } from "lucide-react";
import type { AudioRecorderState, AudioRecorderControls } from "@/hooks/useAudioRecorder";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { ComposerActionTooltipPanel } from "@/components/chat/ComposerActionTooltip";
import { VoiceRecordingOptions } from "@/components/chat/VoiceRecordingOptions";
import type { AutoSubmitSensitivity } from "@/lib/audio-auto-submit";
import {
  EASY_BRAND_WAVE_COLOUR_PROPERTIES,
  EASY_BRAND_WAVE_GRADIENT_STOPS,
  getEasyBrandWaveGradientBounds,
} from "@/lib/easy-brand-wave";
import {
  advanceAudioWaveformGhostPeak,
  getAudioWaveformGhostOpacity,
} from "@/lib/audio-waveform-ghost";

interface AudioRecorderProps {
  state: AudioRecorderState;
  controls: AudioRecorderControls;
  onSend: () => void;
  onCancel: () => void;
  sendDisabled: boolean;
  hideSpeakBack?: boolean;
  speakBackEnabled: boolean;
  speakBackPending: boolean;
  onSpeakBackChange: (enabled: boolean) => void;
  continueListeningEnabled: boolean;
  onContinueListeningChange: (enabled: boolean) => void;
  autoSubmitEnabled: boolean;
  onAutoSubmitChange: (enabled: boolean) => void;
  autoSubmitSensitivity: AutoSubmitSensitivity;
  onAutoSubmitSensitivityChange: (sensitivity: AutoSubmitSensitivity) => void;
  inputDeviceId: string;
  onInputDeviceChange: (deviceId: string) => void;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Canvas-based live waveform visualiser with the Easy three-colour brand wave. */
function WaveformCanvas({
  waveform,
  paused,
}: {
  waveform: Uint8Array | null;
  paused: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const brandColoursRef = useRef<readonly string[] | null>(null);
  const reducedMotionRef = useRef<boolean | null>(null);
  const ghostPeaksRef = useRef<Float32Array | null>(null);
  const ghostHoldUntilRef = useRef<Float64Array | null>(null);
  const lastDrawAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (paused || !waveform) {
      ghostPeaksRef.current = null;
      ghostHoldUntilRef.current = null;
      lastDrawAtRef.current = null;
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w <= 0 || h <= 0) return;

    const pixelWidth = Math.max(1, Math.round(w * dpr));
    const pixelHeight = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (!brandColoursRef.current) {
      const styles = window.getComputedStyle(canvas);
      const colours = EASY_BRAND_WAVE_COLOUR_PROPERTIES.map(
        (property) => styles.getPropertyValue(property).trim(),
      );
      if (colours.some((colour) => colour.length === 0)) return;
      brandColoursRef.current = colours;
    }
    if (reducedMotionRef.current === null) {
      reducedMotionRef.current = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ?? false;
    }

    const barCount = waveform.length;
    if (ghostPeaksRef.current?.length !== barCount) {
      ghostPeaksRef.current = new Float32Array(barCount);
      ghostHoldUntilRef.current = new Float64Array(barCount);
      lastDrawAtRef.current = null;
    }
    const ghostPeaks = ghostPeaksRef.current;
    const ghostHoldUntil = ghostHoldUntilRef.current;
    if (!ghostPeaks || !ghostHoldUntil) return;

    const barWidth = Math.max(2, (w / barCount) * 0.6);
    const gap = (w - barWidth * barCount) / barCount;

    ctx.clearRect(0, 0, w, h);

    const now = performance.now();
    const frameDelta = lastDrawAtRef.current === null
      ? 0
      : now - lastDrawAtRef.current;
    lastDrawAtRef.current = now;
    const reducedMotion = reducedMotionRef.current;
    const [gradientStart, gradientEnd] = getEasyBrandWaveGradientBounds(
      w,
      now,
      reducedMotion,
    );
    const brandGradient = ctx.createLinearGradient(gradientStart, 0, gradientEnd, 0);
    for (const stop of EASY_BRAND_WAVE_GRADIENT_STOPS) {
      brandGradient.addColorStop(stop.offset, brandColoursRef.current[stop.colourIndex]);
    }
    ctx.fillStyle = brandGradient;

    for (let i = 0; i < barCount; i++) {
      // Convert 0-255 (centred at 128) to a bar height, 2x magnified
      const value = Math.min(1, (Math.abs(waveform[i] - 128) / 128) * 2);
      const barHeight = Math.max(2, value * h * 0.9);
      const x = i * (barWidth + gap) + gap / 2;
      const y = (h - barHeight) / 2;

      if (!reducedMotion) {
        const ghostPeak = advanceAudioWaveformGhostPeak(
          ghostPeaks,
          ghostHoldUntil,
          i,
          value,
          now,
          frameDelta,
        );
        const ghostOpacity = getAudioWaveformGhostOpacity(ghostPeak, value);
        if (ghostOpacity > 0) {
          const ghostHeight = Math.max(2, ghostPeak * h * 0.9);
          const ghostY = (h - ghostHeight) / 2;
          const capHeight = Math.max(1.5, Math.min(3, barWidth * 0.8));
          ctx.globalAlpha = ghostOpacity;
          ctx.beginPath();
          ctx.roundRect(x, ghostY, barWidth, capHeight, 1);
          ctx.fill();
        }
      }

      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barHeight, 1);
      ctx.fill();
    }
  }, [paused, waveform]);

  return (
    <canvas
      ref={canvasRef}
      className={cn(
        "h-7 w-full transition-opacity duration-200 ease-out motion-reduce:transition-none",
        paused ? "opacity-0" : "opacity-100",
      )}
      style={{ imageRendering: "pixelated" }}
    />
  );
}

const recorderActionClass =
  "flex h-8 w-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full transition-colors sm:min-h-0 sm:min-w-0";

export function AudioRecorder({
  state,
  controls,
  onSend,
  onCancel,
  sendDisabled,
  hideSpeakBack = false,
  speakBackEnabled,
  speakBackPending,
  onSpeakBackChange,
  continueListeningEnabled,
  onContinueListeningChange,
  autoSubmitEnabled,
  onAutoSubmitChange,
  autoSubmitSensitivity,
  onAutoSubmitSensitivityChange,
  inputDeviceId,
  onInputDeviceChange,
}: AudioRecorderProps) {
  const hoverDelayMs = useFreshHoverDelay(300);
  const handleCancel = useCallback(() => {
    controls.cancel();
    onCancel();
  }, [controls, onCancel]);

  const isPaused = state.phase === "paused";
  const isSending = state.phase === "sending";
  const isWaiting = state.phase === "waiting";
  const cancelTitle = continueListeningEnabled ? "Exit Continue Listening" : "Cancel recording";
  const cancelDescription = continueListeningEnabled
    ? isSending || isWaiting
      ? "Close the recorder and stop listening again after this reply."
      : "Stop this recording, delete its audio, and exit Continue Listening."
    : "Stop this recording and delete the audio captured so far.";
  const canSend = state.phase === "recording" || isPaused;
  const elapsedLabel = formatTime(state.elapsed);
  const handlePauseToggle = useCallback(() => {
    if (isPaused) controls.resume();
    else controls.pause();
  }, [controls, isPaused]);

  return (
    <TooltipProvider delayDuration={hoverDelayMs}>
      <div
        className="flex h-9 w-full min-w-0 items-center gap-1"
        data-testid="audio-recorder-row"
        data-recorder-phase={state.phase}
      >
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={handleCancel}
                className={cn(recorderActionClass, "text-destructive hover:bg-destructive/10")}
                aria-label={cancelTitle}
              >
                <Trash2 className="h-3.5 w-3.5" data-testid="cancel-recording-icon" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={<Trash2 className="h-3.5 w-3.5" />}
                title={cancelTitle}
                description={cancelDescription}
              />
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={handlePauseToggle}
                disabled={state.phase !== "recording" && !isPaused}
                className={cn(
                  "flex h-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-start overflow-hidden rounded-full px-2.5 transition-[width,margin,background-color,color,box-shadow] duration-200 ease-out disabled:opacity-60 motion-reduce:transition-none sm:min-h-0 sm:min-w-0",
                  isPaused
                    ? "mr-1 w-[124px] bg-accent text-foreground shadow-sm hover:bg-accent/80"
                    : "mr-0 w-9 text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                aria-label={isPaused ? "Resume recording" : "Pause recording"}
              >
                <span
                  className="relative h-4 w-4 shrink-0"
                  data-testid="pause-resume-icon"
                  aria-hidden="true"
                >
                  {isPaused
                    ? <Play className="h-4 w-4 fill-current" />
                    : <Pause className="h-4 w-4 fill-current" />}
                </span>
                <span className={cn(
                  "overflow-hidden whitespace-nowrap text-xs font-semibold transition-[max-width,margin,transform,opacity] duration-200 motion-reduce:transition-none",
                  isPaused
                    ? "ml-1.5 max-w-[5rem] translate-x-0 opacity-100"
                    : "ml-0 max-w-0 -translate-x-1 opacity-0",
                )} data-testid="resume-content">
                  <span>Resume</span>
                  <span className="ml-1 font-medium tabular-nums text-muted-foreground">
                    {elapsedLabel}
                  </span>
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={isPaused
                  ? <Play className="h-4 w-4 fill-current" />
                  : <Pause className="h-4 w-4 fill-current" />}
                title={isPaused ? "Resume recording" : "Pause recording"}
                description={isPaused
                  ? "Continue recording without losing the audio already captured."
                  : "Pause capture without discarding the audio already recorded."}
              />
            </TooltipContent>
          </Tooltip>
        </div>

        <div className={cn(
          "flex min-w-0 flex-1 items-center gap-1 px-0",
          !isPaused && "sm:gap-2 sm:pl-1 sm:pr-2",
        )}>
          {isSending || isWaiting ? (
            <div
              className="flex min-w-0 flex-1 items-center justify-center gap-2 text-muted-foreground"
              role="status"
              aria-live="polite"
            >
              {isSending ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : null}
              <span className="truncate text-sm">
                {isSending ? "Sending audio..." : "Waiting for agent..."}
              </span>
            </div>
          ) : (
            <>
              {state.phase === "warming" ? (
                <span
                  className="flex h-4 w-4 shrink-0 items-center justify-center"
                  data-testid="recorder-activity-indicator"
                  aria-hidden="true"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                </span>
              ) : null}
              <span
                className={cn(
                  "mr-2 min-w-[3ch] shrink-0 text-sm font-medium tabular-nums text-foreground",
                  isPaused
                    ? "opacity-0 transition-none"
                    : "opacity-100 transition-opacity delay-200 duration-150 ease-out motion-reduce:transition-none",
                )}
                data-testid="recorder-elapsed"
                aria-hidden={isPaused}
              >
                {elapsedLabel}
              </span>
              <div className="min-w-0 flex-1">
                <WaveformCanvas waveform={state.waveform} paused={isPaused} />
              </div>
              {state.streaming ? (
                <span
                  className="hidden shrink-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:inline"
                  title="Streaming chunks to chat"
                >
                  Stream
                </span>
              ) : null}
            </>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-1"
          role="group"
          aria-label="Voice recording options"
        >
          <VoiceRecordingOptions
            hideSpeakBack={hideSpeakBack}
            speakBackEnabled={speakBackEnabled}
            speakBackPending={speakBackPending}
            onSpeakBackChange={onSpeakBackChange}
            continueListeningEnabled={continueListeningEnabled}
            onContinueListeningChange={onContinueListeningChange}
            autoSubmitEnabled={autoSubmitEnabled}
            onAutoSubmitChange={onAutoSubmitChange}
            autoSubmitSensitivity={autoSubmitSensitivity}
            onAutoSubmitSensitivityChange={onAutoSubmitSensitivityChange}
            inputDeviceId={inputDeviceId}
            onInputDeviceChange={onInputDeviceChange}
          />

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onSend}
                disabled={!canSend || sendDisabled}
                className={cn(
                  recorderActionClass,
                  "bg-foreground text-background hover:bg-foreground/80 disabled:opacity-60",
                )}
                aria-label="Send recording"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={<ArrowUp className="h-4 w-4" />}
                title="Send now"
                description="Stop recording and submit this voice note immediately."
              />
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
    </TooltipProvider>
  );
}
