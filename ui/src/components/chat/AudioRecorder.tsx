/** Compact recorder row that replaces the composer's normal bottom controls. */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowUp, Loader2, Pause, Play, Trash2, X } from "lucide-react";
import type { AudioRecorderState, AudioRecorderControls } from "@/hooks/useAudioRecorder";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { ComposerActionTooltipPanel } from "@/components/chat/ComposerActionTooltip";
import { AutoSendSendingPill } from "@/components/chat/DictationControls";
import { VoiceRecordingOptions } from "@/components/chat/VoiceRecordingOptions";
import type { ComposerMicMode } from "@/contexts/VoiceSettingsContext";
import type { AutoSubmitSensitivity } from "@/lib/audio-auto-submit";
import { formatVoiceShortcut, type VoiceShortcut } from "@/lib/voice-shortcut";
import {
  LED_LANE_ROW_BAND,
  LED_LANE_ROWS,
  createLedLaneMotion,
  getLedLaneGeometry,
  ledLaneColour,
  ledLaneSettle,
  ledLaneStill,
  paintLedLane,
  type LedLaneCell,
  type LedLaneTheme,
} from "@/lib/led-lane-meter";
import {
  AUDIO_LEVEL_BANDS,
  AUDIO_LEVEL_HISTORY_BARS,
  advanceAudioLevelHistory,
  getAudioLevelHistoryLayout,
  getAudioLevelScrollStep,
  medianFrameMs,
  type AudioLevelHistory,
} from "@/lib/audio-level-history";

interface AudioRecorderProps {
  state: AudioRecorderState;
  controls: AudioRecorderControls;
  onSend: () => void;
  onCancel: () => void;
  sendDisabled: boolean;
  hideSpeakBack?: boolean;
  composerMicMode?: ComposerMicMode;
  onComposerMicModeChange?: (mode: ComposerMicMode) => void;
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
  /** Desktop shortcut that starts and stops a voice note; shown on the send control and editable in the options. */
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const FRAME_PERIOD_SAMPLES = 24;

/**
 * Canvas history meter: committed level bars slide left while the bar being
 * built grows at the right edge. The bars are drawn as one lane of the LED sea
 * (led-lane-meter.ts): three rows deep, one per band (bass, mid, treble), each
 * bar rising as stacks of cubes in its band's colour that spring up and
 * settle a little as they travel; each bar keeps the colour it came out in,
 * the three bands moving round the palette together.
 *
 * Smoothness: the painter runs its own frame loop over the hook's shared history
 * object (no React state per frame) and drives the scroll itself, one whole
 * device pixel per frame normalised to the display's refresh rate. Everything is
 * drawn on integer device pixels, so bars never shimmer and every frame moves
 * the same amount. While paused the frozen history is painted once.
 */
function WaveformCanvas({
  waveform,
  paused,
}: {
  waveform: AudioLevelHistory | null;
  paused: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const themeRef = useRef<LedLaneTheme | null>(null);
  const motionRef = useRef(createLedLaneMotion(AUDIO_LEVEL_HISTORY_BARS + 4));
  const reducedMotionRef = useRef<boolean | null>(null);
  const frameIndexRef = useRef(0);
  const frameDeltasRef = useRef<number[]>([]);
  const lastFrameAtRef = useRef<number | null>(null);

  useEffect(() => {
    const paint = (advance: boolean): void => {
      const canvas = canvasRef.current;
      if (!canvas || !waveform) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const W = Math.max(1, Math.round(rect.width * dpr));
      const H = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== W || canvas.height !== H) {
        canvas.width = W;
        canvas.height = H;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);

      if (!themeRef.current) {
        const styles = window.getComputedStyle(canvas);
        // The page is dark when its text is light: the canvas inherits the text colour.
        const [r = 0, g = 0, b = 0] = ((styles.color ?? "").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
        themeRef.current = { dark: 0.2126 * r + 0.7152 * g + 0.0722 * b > 140, ink: [r, g, b] };
      }
      if (reducedMotionRef.current === null) {
        reducedMotionRef.current = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          ?? false;
      }

      const now = performance.now();
      const frameDelta = lastFrameAtRef.current === null ? 0 : now - lastFrameAtRef.current;
      lastFrameAtRef.current = now;
      if (frameDelta > 0) {
        const deltas = frameDeltasRef.current;
        deltas.push(frameDelta);
        if (deltas.length > FRAME_PERIOD_SAMPLES) deltas.shift();
      }

      if (advance) {
        const pitch = getAudioLevelHistoryLayout(W, dpr, 0).pitch;
        const step = reducedMotionRef.current
          ? pitch
          : getAudioLevelScrollStep(frameIndexRef.current, medianFrameMs(frameDeltasRef.current), dpr);
        // Reduced motion: no per-pixel slide; the meter steps a whole bar at a time.
        const reducedStep = reducedMotionRef.current && frameIndexRef.current % 4 !== 0 ? 0 : step;
        advanceAudioLevelHistory(waveform, reducedStep, pitch, frameDelta);
        frameIndexRef.current += 1;
      }

      const layout = getAudioLevelHistoryLayout(W, dpr, waveform.scrollPx);
      ctx.clearRect(0, 0, W, H);
      const theme = themeRef.current;
      const motion = motionRef.current;
      // The springs move only while time runs; a still paint shows them where they are.
      const springDt = advance && !reducedMotionRef.current ? frameDelta : 0;
      const { bands, bandLive, commits } = waveform;
      const bars = bands.length / AUDIO_LEVEL_BANDS;
      const rows: LedLaneCell[][] = Array.from({ length: LED_LANE_ROWS }, () => []);
      const addBar = (x: number, bar: number, bandLevel: (band: number) => number) => {
        // How far behind the head this bar is, continuously as it scrolls. All
        // settling is over within the first 15% of the meter; past it, still.
        const distance = Math.max(0, layout.liveX - x);
        const settle = ledLaneSettle(distance, W);
        const still = reducedMotionRef.current ? 1 : ledLaneStill(distance, W);
        for (let row = 0; row < LED_LANE_ROWS; row++) {
          const band = LED_LANE_ROW_BAND[row];
          const target = bandLevel(band) * settle;
          const sprung = still < 1 ? motion.step(bar, row, target, springDt) : target;
          rows[row].push({
            x,
            height: sprung + (target - sprung) * still,
            // The colour the bar came out in, which it keeps as it travels.
            colour: ledLaneColour(band, theme.dark, bar),
          });
        }
      };
      // Oldest first, so each column covers the side face of the one to its left.
      const visible = Math.min(layout.visibleBars, bars);
      for (let k = visible - 1; k >= 0; k--) {
        const x = layout.committedX(k);
        if (x + layout.barWidth <= 0) continue;
        const slot = (bars - 1 - k) * AUDIO_LEVEL_BANDS;
        addBar(x, commits - 1 - k, (band) => bands[slot + band]);
      }
      addBar(layout.liveX, commits, (band) => bandLive[band]);
      paintLedLane(ctx, getLedLaneGeometry(H, dpr), theme, rows);
    };

    // A frozen bitmap must never be stretched by a layout change, so repaint on resize.
    const canvas = canvasRef.current;
    const observer = canvas && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => paint(false))
      : null;
    if (canvas && observer) observer.observe(canvas);

    if (paused || !waveform) {
      lastFrameAtRef.current = null;
      paint(false);
      return () => observer?.disconnect();
    }
    let frame = 0;
    const loop = () => {
      paint(true);
      frame = requestAnimationFrame(loop);
    };
    paint(true);
    frame = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [paused, waveform]);

  return (
    <canvas
      ref={canvasRef}
      className={cn(
        // A little taller than the row's action buttons, so the lane's cubes have room to stack (operator, 2026-10-13).
        "block h-11 w-full transition-opacity duration-200 ease-out motion-reduce:transition-none",
        paused ? "opacity-40" : "opacity-100",
      )}
    />
  );
}

/**
 * The Resume control grows from 36 px to 124 px and gains a 4 px right margin
 * while paused; the hidden timer slides left by the same 92 px so the meter's
 * width does not change and the control appears to slide over it.
 */
const PAUSED_TIMER_SLIDE_CLASS = "-ml-[92px]";
/** Duration of the Resume control's expand/collapse; the timer's slide matches it. */
const RESUME_COLLAPSE_MS = 200;
/** Tailwind's `ease-out`; CSS's own `ease-out` is a different curve and would put the slide out of step. */
const RESUME_EASING = "cubic-bezier(0, 0, 0.2, 1)";
/**
 * Horizontal extent of the left control group at rest while paused (Cancel 36,
 * gap 4, Resume 124, its right margin 4), plus the row gap and the centre slot's
 * padding. The status pill layer starts here so it sits over the visible meter
 * and is never moved by the group's animation.
 */
const STATUS_LAYER_LEFT_PX = 36 + 4 + 124 + 4 + 4;
const STATUS_LAYER_LEFT_SM_PX = STATUS_LAYER_LEFT_PX + 4;
/** Right control group (Voice options 36, gap 4, Send 36) plus the row gap and padding. */
const STATUS_LAYER_RIGHT_PX = 36 + 4 + 36 + 4;
const STATUS_LAYER_RIGHT_SM_PX = STATUS_LAYER_RIGHT_PX + 8;

const recorderActionClass =
  "flex h-8 w-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full transition-colors sm:min-h-0 sm:min-w-0";

export function AudioRecorder({
  state,
  controls,
  onSend,
  onCancel,
  sendDisabled,
  hideSpeakBack = false,
  composerMicMode = "dictate",
  onComposerMicModeChange,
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
  voiceShortcut = null,
  onVoiceShortcutChange,
}: AudioRecorderProps) {
  const hoverDelayMs = useFreshHoverDelay(300);
  const playbackRef = useRef<HTMLAudioElement>(null);
  const [isPlayingRecovered, setIsPlayingRecovered] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const handleCancel = useCallback(async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      await controls.cancel();
      onCancel();
    } catch {
      // The recorder keeps the item visible and shows its durable storage error.
    } finally {
      setIsCancelling(false);
    }
  }, [controls, isCancelling, onCancel]);

  const isPaused = state.phase === "paused";
  // The options panel is modal, so a recording in progress pauses behind it
  // and picks up again when it closes. A pause the user made themselves is
  // left alone in both directions.
  const optionsPausedRecordingRef = useRef(false);
  const handleOptionsOpenChange = useCallback((open: boolean) => {
    if (open) {
      if (state.phase === "recording") {
        optionsPausedRecordingRef.current = true;
        void controls.pause();
      }
      return;
    }
    if (optionsPausedRecordingRef.current) {
      optionsPausedRecordingRef.current = false;
      controls.resume();
    }
  }, [controls, state.phase]);
  const isRecovered = state.phase === "recovered";
  const isSending = state.phase === "sending";
  const isWaiting = state.phase === "waiting";
  const isAutoSendCountdown = state.phase === "recording" && Boolean(state.autoSendCountdownActive);
  // Audio exists once capture has started; before that the action only closes the recorder.
  const hasCapturedAudio = state.phase === "recording" || isPaused || isRecovered;
  const cancelTitle = isRecovered
    ? "Delete saved recording"
    : continueListeningEnabled
      ? "Exit Continue Listening"
      : hasCapturedAudio
        ? "Cancel recording"
        : "Close recorder";
  const cancelDescription = continueListeningEnabled
    ? isSending || isWaiting
      ? "Close the recorder and stop listening again after this reply."
      : hasCapturedAudio
        ? "Stop this recording, delete its audio, and exit Continue Listening."
        : "Close the recorder and exit Continue Listening. Nothing has been recorded yet."
    : isRecovered
      ? "Delete this recovered voice note from this device."
      : hasCapturedAudio
        ? "Stop this recording and delete the audio captured so far."
        : "Close the recorder. Nothing has been recorded yet.";
  const CancelIcon = hasCapturedAudio ? Trash2 : X;
  const canSend = (
    state.phase === "recording" || isPaused || isRecovered
  ) && state.durability !== "saving" && !isCancelling;
  const elapsedLabel = formatTime(state.elapsed);
  const handlePauseToggle = useCallback(() => {
    if (isPaused) controls.resume();
    else void controls.pause();
  }, [controls, isPaused]);
  const handleRecordOrPlaybackToggle = useCallback(() => {
    if (!isRecovered) {
      handlePauseToggle();
      return;
    }
    const audio = playbackRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play().then(() => setIsPlayingRecovered(true)).catch(() => {});
    } else {
      audio.pause();
      setIsPlayingRecovered(false);
    }
  }, [handlePauseToggle, isRecovered]);

  useEffect(() => {
    const playback = playbackRef.current;
    setIsPlayingRecovered(false);
    return () => {
      if (playback && !playback.paused) playback.pause();
    };
  }, [state.playbackUrl]);

  const PAUSED_SAVED_LABEL = "Paused · Saved on this device";
  const checkpointLabel = state.durability === "error"
    ? state.durabilityError ?? "Couldn’t save this recording. Keep this tab open."
    : isRecovered
      ? "Recovered recording · Saved on this device"
      : state.durability === "saving"
      ? "Saving recording..."
      : PAUSED_SAVED_LABEL;
  // The pill is centred over the meter, so if its text grew from "Saving..." to the
  // final label it would re-centre and appear to bounce left. Reserve the final
  // label's width from the first frame instead.
  const checkpointReserveLabel = isRecovered || state.durability === "error"
    ? checkpointLabel
    : PAUSED_SAVED_LABEL;

  return (
    <TooltipProvider delayDuration={hoverDelayMs}>
      <div
        className="relative flex h-9 w-full min-w-0 items-center gap-1"
        data-testid="audio-recorder-row"
        data-recorder-phase={state.phase}
      >
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => void handleCancel()}
                disabled={isCancelling}
                className={cn(
                  recorderActionClass,
                  // With audio captured, discard is an outlined, tinted destructive circle
                  // beside the filled Send, so the two are weighed as equals at a glance.
                  hasCapturedAudio
                    ? "border border-destructive bg-destructive/10 text-destructive hover:bg-destructive/20"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                aria-label={isCancelling ? "Deleting recording" : cancelTitle}
              >
                {isCancelling ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <CancelIcon
                    className="h-4 w-4"
                    data-testid={hasCapturedAudio ? "cancel-recording-icon" : "close-recorder-icon"}
                  />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={<CancelIcon className="h-4 w-4" />}
                title={cancelTitle}
                description={cancelDescription}
              />
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={handleRecordOrPlaybackToggle}
                disabled={
                  isCancelling || (isRecovered
                    ? !state.playbackUrl
                    : (state.phase !== "recording" && !isPaused) || state.durability === "saving")
                }
                className={cn(
                  "flex h-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-start overflow-hidden rounded-full px-2.5 transition-[width,margin,background-color,color,box-shadow] duration-200 ease-out disabled:opacity-60 motion-reduce:transition-none sm:min-h-0 sm:min-w-0",
                  isPaused || isRecovered
                    ? "mr-1 w-[124px] bg-accent text-foreground shadow-sm hover:bg-accent/80"
                    : "mr-0 w-9 text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                aria-label={isRecovered
                  ? isPlayingRecovered ? "Pause recovered recording" : "Play recovered recording"
                  : isPaused ? "Resume recording" : "Pause recording"}
              >
                <span
                  className="relative h-4 w-4 shrink-0"
                  data-testid="pause-resume-icon"
                  aria-hidden="true"
                >
                  {isPaused || (isRecovered && !isPlayingRecovered)
                    ? <Play className="h-4 w-4 fill-current" />
                    : <Pause className="h-4 w-4 fill-current" />}
                </span>
                <span className={cn(
                  "overflow-hidden whitespace-nowrap text-xs font-semibold transition-[max-width,margin,transform,opacity] duration-200 motion-reduce:transition-none",
                  isPaused || isRecovered
                    ? "ml-1.5 max-w-[5rem] translate-x-0 opacity-100"
                    : "ml-0 max-w-0 -translate-x-1 opacity-0",
                )} data-testid="resume-content">
                  <span>{isRecovered ? isPlayingRecovered ? "Pause" : "Play" : "Resume"}</span>
                  <span className="ml-1 font-medium tabular-nums text-muted-foreground">
                    {elapsedLabel}
                  </span>
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={isPaused || (isRecovered && !isPlayingRecovered)
                  ? <Play className="h-4 w-4 fill-current" />
                  : <Pause className="h-4 w-4 fill-current" />}
                title={isRecovered
                  ? isPlayingRecovered ? "Pause recovered recording" : "Play recovered recording"
                  : isPaused ? "Resume recording" : "Pause recording"}
                description={isRecovered
                  ? "Listen to the voice note recovered from this device before sending it."
                  : isPaused
                    ? "Continue recording without losing the audio already captured."
                    : "Pause capture and save the audio already recorded on this device."}
              />
            </TooltipContent>
          </Tooltip>
        </div>

        <div className="relative flex min-w-0 flex-1 items-center gap-1 px-0 sm:gap-2 sm:pl-1 sm:pr-2">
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
              {/* Paused: the timer slides under the expanded Resume control by exactly the
                  control's growth, so the meter keeps its width and the button covers it. */}
              <span
                className={cn(
                  "mr-2 min-w-[3ch] shrink-0 text-sm font-medium tabular-nums text-foreground motion-reduce:!transition-none",
                  isPaused || isRecovered
                    ? `opacity-0 ${PAUSED_TIMER_SLIDE_CLASS}`
                    : isAutoSendCountdown
                      ? "ml-0 opacity-0"
                      : "ml-0 opacity-100",
                )}
                style={{
                  // The slide always runs with the same duration and curve as the Resume
                  // control's width, so the meter's width is constant at every instant and
                  // the control slides over it. Pausing hides the timer at once; resuming
                  // slides it back while still invisible, then fades it in, so it never
                  // appears to fly out from behind the button.
                  transition: isPaused || isRecovered || isAutoSendCountdown
                    ? `margin-left ${RESUME_COLLAPSE_MS}ms ${RESUME_EASING}, opacity 0s`
                    : `margin-left ${RESUME_COLLAPSE_MS}ms ${RESUME_EASING}, opacity 150ms ${RESUME_EASING} ${RESUME_COLLAPSE_MS}ms`,
                }}
                data-testid="recorder-elapsed"
                aria-hidden={isPaused || isRecovered || isAutoSendCountdown}
              >
                {elapsedLabel}
              </span>
              <div
                className={cn(
                  "relative min-w-0 flex-1",
                  (state.phase === "recording" || isPaused) && "cursor-pointer",
                  isAutoSendCountdown && "opacity-20",
                )}
                data-testid="recorder-meter"
                title={state.phase === "recording"
                  ? "Pause recording"
                  : isPaused ? "Resume recording" : undefined}
                onClick={state.phase === "recording" || isPaused ? handlePauseToggle : undefined}
              >
                <WaveformCanvas waveform={state.waveform} paused={isPaused || isRecovered} />
              </div>
              {state.streaming ? (
                <span
                  className="hidden shrink-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:inline"
                  title="Streaming chunks to chat"
                >
                  Stream
                </span>
              ) : null}
              {isAutoSendCountdown ? (
                <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center">
                  <AutoSendSendingPill
                    testId="recorder-sending-countdown"
                    title="Tap to cancel auto send and pause recording"
                    onCancel={() => void (controls.cancelAutoSendCountdown ? controls.cancelAutoSendCountdown() : controls.pause())}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>

        {(isPaused || isRecovered) && !isSending && !isWaiting ? (
          // Own layer on the row, placed from the controls' settled widths, so the
          // Resume control's animation and the flex reflow it causes cannot move it.
          <div
            className={cn(
              "pointer-events-none absolute inset-y-0 z-[5] flex items-center justify-center",
              "left-[var(--status-left)] right-[var(--status-right)] sm:left-[var(--status-left-sm)] sm:right-[var(--status-right-sm)]",
            )}
            style={{
              "--status-left": `${STATUS_LAYER_LEFT_PX}px`,
              "--status-left-sm": `${STATUS_LAYER_LEFT_SM_PX}px`,
              "--status-right": `${STATUS_LAYER_RIGHT_PX}px`,
              "--status-right-sm": `${STATUS_LAYER_RIGHT_SM_PX}px`,
            } as CSSProperties}
            role="status"
            aria-live="polite"
            data-testid="recorder-status-layer"
          >
            <span
              className={cn(
                "grid max-w-full rounded-full bg-background/85 px-2 py-0.5 text-center text-xs backdrop-blur-[2px]",
                state.durability === "error" ? "text-destructive" : "text-muted-foreground",
              )}
              data-testid="recorder-checkpoint-pill"
            >
              <span className="col-start-1 row-start-1 truncate">{checkpointLabel}</span>
              <span className="invisible col-start-1 row-start-1 truncate" aria-hidden="true">
                {checkpointReserveLabel}
              </span>
            </span>
          </div>
        ) : null}

        <div
          className="relative z-10 flex shrink-0 items-center gap-1"
          role="group"
          aria-label="Voice recording options"
        >
          <VoiceRecordingOptions
            composerMicMode={composerMicMode}
            onComposerMicModeChange={onComposerMicModeChange}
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
            voiceShortcut={voiceShortcut}
            onVoiceShortcutChange={onVoiceShortcutChange}
            onOpenChange={handleOptionsOpenChange}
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
                aria-label={isRecovered ? "Send recovered recording" : "Send recording"}
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" arrow className="p-3">
              <ComposerActionTooltipPanel
                icon={<ArrowUp className="h-4 w-4" />}
                title="Send now"
                badge={voiceShortcut ? formatVoiceShortcut(voiceShortcut) : undefined}
                description={isRecovered
                  ? "Send this recovered voice note."
                  : "Stop recording and submit this voice note immediately."}
              />
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
      {state.playbackUrl ? (
        <audio
          ref={playbackRef}
          src={state.playbackUrl}
          className="hidden"
          onEnded={() => setIsPlayingRecovered(false)}
        />
      ) : null}
    </TooltipProvider>
  );
}
