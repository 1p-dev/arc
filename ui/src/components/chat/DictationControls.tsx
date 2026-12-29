/**
 * Composer dictation controls (T-1206):
 * - `DictationVuPill`: compact rounded pill (`[ × | ● <live VU> | ■ ]`) that
 *   takes the sibling icons' space while dictating, showing the active
 *   transcriber in its tooltip and a clear Repeat2 indicator when the
 *   Continue listening hands-free loop is active.
 * - `DictationMicButton`: desktop split mic+chevron (and right-click) and
 *   phone tap/long-press mic button that opens the unified Voice options panel.
 *
 * - `DictationNotice`: the composer's text button after a hands-free pause or the 5-minute cap; a tap listens again.
 *
 * Corners: the mic, its arrow, the pill, its buttons and the notices take the app's global squircle (`index.css`), as the
 * composer's other buttons do (Frank, 7 Dec 2026: "the rounded borders are not squirkles.. they're round"). Only the
 * dots and the loop badge set `[corner-shape:round]`, since a dot or badge stays a circle (dev-skills/ui-surfaces).
 */

import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { AudioLines, ChevronDown, Mic, Repeat2, Square, X } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import type { LiveDictationPhase, LiveDictationSessionInfo } from "@/hooks/useLiveDictation";
import { cn } from "@/lib/utils";
import type { ComposerMicMode } from "@/contexts/VoiceSettingsContext";

const PHONE_LONG_PRESS_MS = 450;
const REDUCED_MOTION_FRAME_MS = 250; // 4 Hz stepped cadence under prefers-reduced-motion

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

export function AutoSendSendingPill({
  onCancel,
  testId = "dictation-sending-countdown",
  title = "Tap to cancel auto send and keep your text",
}: { onCancel: () => void; testId?: string; title?: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onCancel}
      aria-label="Cancel auto send"
      title={title}
      className="pointer-events-auto flex items-center gap-1.5 whitespace-nowrap rounded-full bg-sidebar-primary px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-sidebar-primary/80"
    >
      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary [corner-shape:round] motion-reduce:animate-none" aria-hidden="true" />
      <span role="status" aria-live="polite" className="inline-flex items-center gap-1.5">
        <span>Sending…</span>
        <span className="text-[11px] text-muted-foreground">Tap to cancel</span>
      </span>
    </button>
  );
}

export interface DictationVuPillProps {
  phase: LiveDictationPhase;
  session: LiveDictationSessionInfo | null;
  phone: boolean;
  continueListeningActive: boolean;
  /** True during a rearmed take's visible "Sending…" countdown (tap cancels send & keeps text). */
  autoSendCountdownActive?: boolean;
  sampleLevels: (bars: Float32Array) => number;
  onCancel: () => void;
  onStop: () => void;
  onCancelAutoSend?: () => void;
}

export function DictationVuPill({
  phase,
  session,
  phone,
  continueListeningActive,
  autoSendCountdownActive = false,
  sampleLevels,
  onCancel,
  onStop,
  onCancelAutoSend,
}: DictationVuPillProps) {
  const barCount = phone ? 9 : 16;
  const maxBarPx = phone ? 18 : 16;
  const barWidth = 2.5;
  const barGap = 2.5;
  const canvasWidth = Math.ceil(barCount * barWidth + (barCount - 1) * barGap);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sampleRef = useRef(sampleLevels);
  sampleRef.current = sampleLevels;

  // Drive live VU canvas via rAF without React per-frame re-renders; unmount stops GPU work.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(canvasWidth * dpr);
    canvas.height = Math.round(maxBarPx * dpr);

    const target = new Float32Array(barCount);
    const smoothed = new Float32Array(barCount).fill(0.16);
    const reduced = prefersReducedMotion();
    let rafId = 0;
    let lastDraw = 0;
    let disposed = false;

    const draw = (now: number) => {
      if (disposed) return;
      rafId = requestAnimationFrame(draw);
      if (reduced && now - lastDraw < REDUCED_MOTION_FRAME_MS) return;
      lastDraw = now;

      if (phase === "listening") {
        sampleRef.current(target);
      } else {
        // Subtle calm resting bars while connecting or flushing stop.
        for (let i = 0; i < barCount; i++) {
          target[i] = 0.16 + 0.06 * Math.sin(now / 260 + i * 0.55);
        }
      }

      const style = getComputedStyle(canvas);
      const ink = style.color || "currentColor";

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, canvasWidth, maxBarPx);
      ctx.fillStyle = ink;

      for (let i = 0; i < barCount; i++) {
        const nextVal = reduced
          ? target[i]
          : smoothed[i] + (target[i] - smoothed[i]) * (target[i] > smoothed[i] ? 0.45 : 0.22);
        smoothed[i] = nextVal;
        const h = Math.max(3, Math.round(nextVal * maxBarPx));
        const x = i * (barWidth + barGap);
        const y = (maxBarPx - h) / 2;
        ctx.globalAlpha = nextVal > 0.45 ? 0.88 : 0.42;
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, barWidth, h, barWidth / 2);
        } else {
          ctx.rect(x, y, barWidth, h);
        }
        ctx.fill();
      }
      ctx.restore();
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
    };
  }, [barCount, canvasWidth, maxBarPx, phase]);

  const transcriberSummary = session
    ? session.mode === "chunked"
      ? `Listening via ${session.providerName} (chunked)`
      : `Listening via ${session.providerName} · ${session.model}`
    : phase === "stopping"
      ? "Finishing dictation…"
      : "Connecting transcriber…";

  const tooltipDescription = continueListeningActive
    ? `${transcriberSummary}. Continue listening is on — will listen again after the reply.`
    : transcriberSummary;

  return (
    <div
      data-testid="dictation-vu-pill"
      data-dictation-phase={phase}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full bg-muted text-foreground animate-in fade-in-0 slide-in-from-right-2 duration-200 ease-out motion-reduce:animate-none dark:bg-background",
        phone ? "h-10 gap-1 px-1" : "h-8 gap-1.5 px-1",
      )}
    >
      <button
        type="button"
        onClick={onCancel}
        aria-label="Cancel dictation"
        title="Cancel dictation"
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-foreground dark:hover:bg-sidebar-primary",
          phone ? "h-7 w-7" : "h-6 w-6",
        )}
      >
        <X className="h-3.5 w-3.5" />
      </button>

      {autoSendCountdownActive ? (
        <AutoSendSendingPill onCancel={onCancelAutoSend ?? onStop} />
      ) : null}
      <div className={cn("relative", autoSendCountdownActive && "hidden")}>
        {!autoSendCountdownActive ? (
          <ComposerActionTooltip
            icon={continueListeningActive ? <Repeat2 className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
            title={continueListeningActive ? "Listening (Continue listening)" : "Dictating"}
            description={tooltipDescription}
          >
            <span className="absolute inset-0" />
          </ComposerActionTooltip>
        ) : null}
        <div
          className="flex items-center gap-1.5 px-0.5 text-foreground"
          role={autoSendCountdownActive ? undefined : "status"}
          aria-live={autoSendCountdownActive ? undefined : "polite"}
          aria-hidden={autoSendCountdownActive || undefined}
          aria-label={tooltipDescription}
          title={tooltipDescription}
        >
          {!autoSendCountdownActive ? (
            <>
              <span
                data-testid="dictation-live-dot"
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full bg-destructive [corner-shape:round]",
                  phase === "connecting" && "animate-pulse motion-reduce:animate-none",
                )}
                aria-hidden="true"
              />
              {continueListeningActive ? (
                <>
                  <Repeat2
                    data-testid="dictation-loop-indicator"
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-label="Continue listening active"
                  />
                  <span
                    data-testid="dictation-listening-label"
                    className="text-xs font-medium leading-none text-foreground"
                  >
                    Listening
                  </span>
                </>
              ) : null}
            </>
          ) : null}
          <canvas
            ref={canvasRef}
            data-testid="dictation-vu-canvas"
            style={{ width: canvasWidth, height: maxBarPx }}
            className="block shrink-0 text-destructive"
            aria-hidden="true"
          />
        </div>
      </div>

      <button
        type="button"
        onClick={onStop}
        disabled={phase === "stopping" && !autoSendCountdownActive}
        aria-label="Stop dictating"
        title="Stop dictating (keeps text)"
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive transition-colors hover:bg-destructive/25 disabled:opacity-50",
          phone ? "h-7 w-7" : "h-6 w-6",
        )}
      >
        <Square className="h-2.5 w-2.5 fill-current" />
      </button>
    </div>
  );
}

const NOTICE_TEXT = {
  paused: { testId: "dictation-loop-paused", text: "Paused · tap the mic to keep listening" },
  "max-duration": { testId: "dictation-max-duration-notice", text: "Stopped at 5-min limit · text kept" },
} as const;

/** The notice in the mic's place after Continue listening paused at its cap, or a take stopped at the 5-minute limit. */
export function DictationNotice({ kind, onClick }: { kind: keyof typeof NOTICE_TEXT; onClick: () => void }) {
  const { testId, text } = NOTICE_TEXT[kind];
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-primary hover:text-foreground dark:bg-sidebar-primary dark:text-foreground"
    >
      <span>{text}</span>
    </button>
  );
}

export interface DictationMicButtonProps {
  mode: ComposerMicMode;
  phone: boolean;
  disabled?: boolean;
  /** True when Continue listening is enabled, showing an accented resting state with a loop mark. */
  continueListeningEnabled?: boolean;
  shortcutLabel?: string | null;
  optionsOpen: boolean;
  onStart: () => void;
  onOpenOptions: () => void;
}

export function DictationMicButton({
  mode,
  phone,
  disabled = false,
  continueListeningEnabled = false,
  shortcutLabel,
  optionsOpen,
  onStart,
  onOpenOptions,
}: DictationMicButtonProps) {
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef(false);

  const clearLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => clearLongPress, []);

  const isDictate = mode === "dictate";
  const Icon = isDictate ? Mic : AudioLines;
  const actionLabel = isDictate ? "Dictate" : "Send as a voice note";
  const tooltipTitle = continueListeningEnabled ? "Continue listening is on" : actionLabel;
  const actionDescription = continueListeningEnabled
    ? isDictate
      ? shortcutLabel
        ? `Dictate (${shortcutLabel}) — listens again after every agent reply. Right-click or use the chevron for Voice options.`
        : "Dictate — listens again after every agent reply. Right-click or use the chevron for Voice options."
      : shortcutLabel
        ? `Send as a voice note (${shortcutLabel}) — listens again after every agent reply. Right-click or use the chevron for Voice options.`
        : "Send as a voice note — listens again after every agent reply. Right-click or use the chevron for Voice options."
    : isDictate
      ? shortcutLabel
        ? `Write live into the box as you speak (${shortcutLabel}). Right-click or use the chevron for Voice options.`
        : "Write live into the box as you speak. Right-click or use the chevron for Voice options."
      : shortcutLabel
        ? `Record and attach a voice note (${shortcutLabel}). Right-click or use the chevron for Voice options.`
        : "Record and attach a voice note. Right-click or use the chevron for Voice options.";

  const handleContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (!disabled) onOpenOptions();
  };

  if (phone) {
    const handlePointerDown = (e: PointerEvent<HTMLButtonElement>) => {
      if (disabled || e.button === 2) return;
      longPressTriggeredRef.current = false;
      clearLongPress();
      longPressTimerRef.current = setTimeout(() => {
        longPressTriggeredRef.current = true;
        onOpenOptions();
      }, PHONE_LONG_PRESS_MS);
    };

    const handlePointerUpOrCancel = () => {
      clearLongPress();
    };

    const handleClick = () => {
      if (longPressTriggeredRef.current) {
        longPressTriggeredRef.current = false;
        return;
      }
      onStart();
    };

    return (
      <button
        type="button"
        data-testid="composer-mic-button"
        data-continue-listening={continueListeningEnabled ? "on" : "off"}
        disabled={disabled}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        onPointerLeave={handlePointerUpOrCancel}
        onContextMenu={handleContextMenu}
        onClick={handleClick}
        aria-label={continueListeningEnabled ? `${actionLabel} — Continue listening is on` : actionLabel}
        aria-pressed={continueListeningEnabled}
        title={tooltipTitle}
        className={cn(
          "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40",
          continueListeningEnabled
            ? "bg-sidebar-primary text-foreground hover:bg-sidebar-primary/80"
            : "text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        <Icon className="h-5 w-5" />
        {continueListeningEnabled ? (
          <span
            data-testid="composer-mic-loop-mark"
            aria-hidden="true"
            className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-primary-foreground [corner-shape:round]"
          >
            <Repeat2 className="h-2.5 w-2.5" strokeWidth={2.5} />
          </span>
        ) : null}
      </button>
    );
  }

  return (
    <div
      data-testid="composer-mic-split"
      data-continue-listening={continueListeningEnabled ? "on" : "off"}
      className={cn(
        "inline-flex h-8 shrink-0 items-center rounded-full transition-colors",
        continueListeningEnabled
          ? "bg-sidebar-primary text-foreground"
          : optionsOpen
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/60",
      )}
    >
      <ComposerActionTooltip
        icon={continueListeningEnabled ? <Repeat2 className="h-4 w-4" /> : <Icon className="h-4 w-4" />}
        title={tooltipTitle}
        description={actionDescription}
        suppressed={optionsOpen}
      >
        <button
          type="button"
          data-testid="composer-mic-button"
          data-continue-listening={continueListeningEnabled ? "on" : "off"}
          disabled={disabled}
          onClick={onStart}
          onContextMenu={handleContextMenu}
          aria-label={continueListeningEnabled ? `${actionLabel} — Continue listening is on` : actionLabel}
          aria-pressed={continueListeningEnabled}
          title={tooltipTitle}
          className={cn(
            "flex h-8 items-center justify-center gap-1 rounded-l-full pl-2 pr-1.5 transition-colors disabled:opacity-40",
            continueListeningEnabled
              ? "text-foreground hover:bg-foreground/[0.06]"
              : "pr-1 text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Icon className="h-4 w-4" />
          {continueListeningEnabled ? (
            <Repeat2
              data-testid="composer-mic-loop-mark"
              className="h-3 w-3 shrink-0 text-muted-foreground"
              strokeWidth={2.25}
              aria-hidden="true"
            />
          ) : null}
        </button>
      </ComposerActionTooltip>
      {!continueListeningEnabled ? (
        <span className="h-3.5 w-px bg-border" aria-hidden="true" />
      ) : null}
      <ComposerActionTooltip
        icon={<ChevronDown className="h-4 w-4" />}
        title="Voice options"
        description="Switch between Dictate and Voice note, or configure Speak back, Continue listening, Auto send, shortcut, and microphone."
        suppressed={optionsOpen}
      >
        <button
          type="button"
          data-testid="composer-mic-options-trigger"
          disabled={disabled}
          onClick={onOpenOptions}
          onContextMenu={handleContextMenu}
          aria-label="Voice options"
          aria-haspopup="dialog"
          aria-expanded={optionsOpen}
          className={cn(
            "flex h-8 items-center justify-center rounded-r-full pl-0.5 pr-1.5 transition-colors disabled:opacity-40",
            continueListeningEnabled
              ? "text-foreground hover:bg-foreground/[0.06]"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <ChevronDown className="h-3 w-3 opacity-80" />
        </button>
      </ComposerActionTooltip>
    </div>
  );
}
