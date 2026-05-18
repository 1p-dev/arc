/**
 * Full-width audio recorder that replaces the composer input.
 *
 * Shows a live waveform visualiser with purple/blue bars, elapsed time,
 * and cancel (trash) / send controls.
 */

import { useCallback, useEffect, useRef } from "react";
import { ArrowUp, Square } from "lucide-react";
import type { AudioRecorderState, AudioRecorderControls } from "@/hooks/useAudioRecorder";

interface AudioRecorderProps {
  state: AudioRecorderState;
  controls: AudioRecorderControls;
  onComplete: (blob: Blob) => void;
  onCancel: () => void;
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

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-12"
      style={{ imageRendering: "pixelated" }}
    />
  );
}

export function AudioRecorder({ state, controls, onComplete, onCancel }: AudioRecorderProps) {
  const handleSend = useCallback(async () => {
    const blob = await controls.stop();
    if (blob && blob.size > 0) {
      onComplete(blob);
    }
  }, [controls, onComplete]);

  const handleCancel = useCallback(() => {
    controls.cancel();
    onCancel();
  }, [controls, onCancel]);

  return (
    <div className="flex items-center gap-3 w-full px-4 py-3">
      {/* Stop / cancel button */}
      <button
        type="button"
        onClick={handleCancel}
        className="shrink-0 w-8 h-8 rounded-full bg-destructive hover:bg-destructive flex items-center justify-center transition-colors text-white"
        title="Stop recording"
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
            className="text-[10px] uppercase tracking-wider font-medium text-brand-icon px-1.5 py-0.5 rounded bg-brand-icon/12"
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

      {/* Send button */}
      <button
        type="button"
        onClick={handleSend}
        className="shrink-0 w-8 h-8 rounded-full bg-foreground text-background flex items-center justify-center hover:bg-foreground/80 transition-colors"
        title="Send recording"
      >
        <ArrowUp className="w-4 h-4" />
      </button>
    </div>
  );
}
