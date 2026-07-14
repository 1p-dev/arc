/**
 * Full-width audio recorder that replaces the composer input.
 *
 * Shows a live waveform visualiser with purple/blue bars, elapsed time,
 * and cancel (trash) / send controls.
 */

import { useCallback, useEffect, useRef } from "react";
import { ArrowUp, Loader2, Square, Volume2 } from "lucide-react";
import type { AudioRecorderState, AudioRecorderControls } from "@/hooks/useAudioRecorder";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface AudioRecorderProps {
  state: AudioRecorderState;
  controls: AudioRecorderControls;
  onSend: () => void;
  onCancel: () => void;
  speakBackEnabled: boolean;
  speakBackPending: boolean;
  onSpeakBackChange: (enabled: boolean) => void;
  autoSubmitEnabled: boolean;
  onAutoSubmitChange: (enabled: boolean) => void;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Canvas-based live waveform visualiser with purple/blue gradient bars. */
function WaveformCanvas({ waveform }: { waveform: Uint8Array | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !waveform) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    const barCount = waveform.length;
    const barWidth = Math.max(2, (w / barCount) * 0.6);
    const gap = (w - barWidth * barCount) / barCount;

    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < barCount; i++) {
      // Convert 0-255 (centred at 128) to a bar height, 2x magnified
      const value = Math.min(1, (Math.abs(waveform[i] - 128) / 128) * 2);
      const barHeight = Math.max(2, value * h * 0.9);
      const x = i * (barWidth + gap) + gap / 2;
      const y = (h - barHeight) / 2;

      // Purple-to-blue gradient based on bar position
      const hue = 260 + (i / barCount) * 40; // 260 (purple) -> 300 (blue-purple)
      const lightness = 55 + value * 15;
      ctx.fillStyle = `hsl(${hue}, 70%, ${lightness}%)`;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barHeight, 1);
      ctx.fill();
    }
  }, [waveform]);

  return <canvas ref={canvasRef} className="w-full h-12" style={{ imageRendering: "pixelated" }} />;
}

export function AudioRecorder({
  state,
  controls,
  onSend,
  onCancel,
  speakBackEnabled,
  speakBackPending,
  onSpeakBackChange,
  autoSubmitEnabled,
  onAutoSubmitChange,
}: AudioRecorderProps) {
  const handleCancel = useCallback(() => {
    controls.cancel();
    onCancel();
  }, [controls, onCancel]);

  return (
    <div className="flex w-full items-center gap-2 px-2 py-3 sm:gap-3 sm:px-4">
      {/* Stop / cancel button */}
      <button
        type="button"
        onClick={handleCancel}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-destructive text-white transition-colors hover:bg-destructive"
        aria-label="Cancel recording"
        title="Cancel recording"
      >
        <Square className="w-3.5 h-3.5 fill-current" />
      </button>

      {/* Pulsing record indicator + time */}
      <div className="flex items-center gap-2 shrink-0">
        <div className="w-2.5 h-2.5 rounded-full bg-destructive animate-pulse" />
        <span className="text-sm font-mono text-foreground tabular-nums min-w-[3ch]">
          {formatTime(state.elapsed)}
        </span>
        {state.streaming && (
          <span
            className="hidden rounded bg-brand-icon/12 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-brand-icon sm:inline-flex"
            title="Streaming chunks to chat"
          >
            Stream
          </span>
        )}
      </div>

      {/* Live waveform */}
      <div className="flex-1 min-w-0">
        <WaveformCanvas waveform={state.waveform} />
      </div>

      <TooltipProvider delayDuration={300}>
        <div
          className="flex shrink-0 items-center gap-1.5"
          role="group"
          aria-label="Voice recording options"
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Speak back"
                aria-pressed={speakBackEnabled}
                disabled={speakBackPending}
                onClick={() => onSpeakBackChange(!speakBackEnabled)}
                className={cn(
                  "flex h-11 w-11 items-center justify-center rounded-full border transition-colors disabled:opacity-60",
                  speakBackEnabled
                    ? "border-brand-icon/35 bg-brand-icon/12 text-brand-icon"
                    : "border-border bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {speakBackPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Volume2 className="h-4 w-4" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">
              Speak back: include a spoken version of each assistant reply.
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Auto send"
                aria-pressed={autoSubmitEnabled}
                onClick={() => onAutoSubmitChange(!autoSubmitEnabled)}
                className={cn(
                  "flex h-11 min-w-12 items-center justify-center rounded-full border px-2 text-[10px] font-semibold uppercase tracking-wide transition-colors",
                  autoSubmitEnabled
                    ? "border-brand-icon/35 bg-brand-icon/12 text-brand-icon"
                    : "border-border bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                Auto
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">
              Auto send: submit the recording after you stop speaking.
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onSend}
                disabled={speakBackPending}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-foreground text-background transition-colors hover:bg-foreground/80 disabled:opacity-60"
                aria-label="Send recording"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">Send recording now.</TooltipContent>
          </Tooltip>
        </div>
      </TooltipProvider>
    </div>
  );
}
