import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square, Trash2 } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useLiveDictation } from "@/hooks/useLiveDictation";
import { cn } from "@/lib/utils";
import type { AppVoiceCaptureResult } from "./app-frame-protocol";
import { uploadProjectVoiceBlob, type AppVoiceCaptureMode } from "./app-voice-capture";

/**
 * Parent-page-owned voice capture overlay rendered inside `AppView` over a sandboxed app iframe.
 *
 * Runs on Arc's own origin (never inside the app frame), so microphone permission, live recording
 * state, and workspace upload credentials never enter the opaque-origin frame.
 */

export type AppVoiceCaptureBarProps = {
  projectId: string;
  initialMode?: AppVoiceCaptureMode;
  /** Optional agentId sourced strictly from the host's own context (never from the app frame). */
  agentId?: string;
  onComplete: (result: AppVoiceCaptureResult | null) => void;
  onError: (message: string) => void;
};

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function pickAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  for (const candidate of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "audio/webm";
}

export function AppVoiceCaptureBar({
  projectId,
  initialMode = "record",
  agentId,
  onComplete,
  onError,
}: AppVoiceCaptureBarProps) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [mode, setMode] = useState<AppVoiceCaptureMode>(initialMode);
  const [armed, setArmed] = useState(true);
  const [recording, setRecording] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [dictatedText, setDictatedText] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const discardRef = useRef(false);
  const settledRef = useRef(false);
  const dictatedTextRef = useRef("");
  dictatedTextRef.current = dictatedText;

  const finish = useCallback(
    (result: AppVoiceCaptureResult | null) => {
      if (settledRef.current) return;
      settledRef.current = true;
      onComplete(result);
    },
    [onComplete],
  );

  const fail = useCallback(
    (message: string) => {
      if (settledRef.current) return;
      settledRef.current = true;
      onError(message);
    },
    [onError],
  );

  const cleanupRecorder = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const rec = recorderRef.current;
    if (rec && rec.state === "recording") {
      discardRef.current = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
    chunksRef.current = [];
    setRecording(false);
  }, []);

  const dictation = useLiveDictation({
    gateway,
    gatewayConnected: status === "connected",
    agentId,
    inputDeviceId: "",
    autoSubmitEnabled: false,
    autoSubmitSensitivity: "balanced",
    speakBackPending: false,
    getTextAndSelection: () => ({
      text: dictatedTextRef.current,
      selection: { start: dictatedTextRef.current.length, end: dictatedTextRef.current.length },
    }),
    setTextAndSelection: (text) => {
      dictatedTextRef.current = text;
      setDictatedText(text);
    },
    onSubmitText: () => {
      const trimmed = dictatedTextRef.current.trim();
      finish(trimmed ? { kind: "text", text: trimmed } : null);
    },
  });

  const startVoiceNote = useCallback(async () => {
    setLocalError(null);
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      fail("Voice recording is not available in this browser.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (settledRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const mimeType = pickAudioMimeType();
      const rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(mimeType) ? { mimeType } : undefined);
      recorderRef.current = rec;
      chunksRef.current = [];
      discardRef.current = false;

      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        const chunks = chunksRef.current;
        chunksRef.current = [];
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        recorderRef.current = null;
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        setRecording(false);
        if (discardRef.current || settledRef.current || chunks.length === 0) {
          return;
        }
        const resolvedMime = rec.mimeType || mimeType;
        const blob = new Blob(chunks, { type: resolvedMime });
        if (blob.size === 0) {
          finish(null);
          return;
        }
        setUploading(true);
        void uploadProjectVoiceBlob(gateway, projectId, blob, resolvedMime).then(
          (attachment) => {
            setUploading(false);
            finish({ kind: "attachment", attachment });
          },
          (err: unknown) => {
            setUploading(false);
            fail(err instanceof Error ? err.message : "Could not upload voice note.");
          },
        );
      };

      rec.start(250);
      setRecording(true);
      setSeconds(0);
      timerRef.current = setInterval(() => setSeconds((n) => n + 1), 1000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Microphone access was denied.";
      fail(msg);
    }
  }, [fail, finish, gateway, projectId]);

  // Never open the microphone on mount: wait for an explicit press on this host-origin bar so a
  // sandboxed frame cannot start `getUserMedia` via focus cycling while the operator clicks elsewhere.
  useEffect(() => {
    return () => {
      cleanupRecorder();
      void dictation.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount cleanup only
  }, []);

  const handleStart = () => {
    if (!armed || uploading) return;
    setArmed(false);
    setLocalError(null);
    if (mode === "record") {
      void startVoiceNote();
      return;
    }
    setDictatedText("");
    dictatedTextRef.current = "";
    void dictation.start().then((started) => {
      if (!started && !settledRef.current) {
        setArmed(true);
        setLocalError("Live dictation is unavailable; switch to Voice note to record audio.");
      }
    });
  };

  // Cancel on Escape key.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cleanupRecorder();
      void dictation.cancel();
      finish(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cleanupRecorder, dictation, finish]);

  const handleCancel = () => {
    cleanupRecorder();
    void dictation.cancel();
    finish(null);
  };

  const handleAttach = () => {
    if (mode === "record") {
      discardRef.current = false;
      const rec = recorderRef.current;
      if (rec && rec.state === "recording") {
        rec.stop();
      } else {
        finish(null);
      }
      return;
    }
    void dictation.stop().then(() => {
      const trimmed = dictatedTextRef.current.trim();
      finish(trimmed ? { kind: "text", text: trimmed } : null);
    });
  };

  const switchMode = (next: AppVoiceCaptureMode) => {
    if (next === mode || uploading) return;
    if (!armed) {
      if (mode === "record") cleanupRecorder();
      else void dictation.cancel();
      setArmed(true);
    }
    setLocalError(null);
    setMode(next);
  };

  return (
    <div
      role="dialog"
      aria-label="Voice capture"
      data-app-voice-capture=""
      className="absolute inset-x-0 bottom-3 z-20 mx-auto flex max-w-[680px] flex-col gap-2 rounded-2xl border border-border bg-card/98 px-4 py-3 text-sm text-foreground shadow-[var(--shadow-floating)] backdrop-blur-sm"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <span
          className={cn(
            "inline-flex h-2.5 w-2.5 shrink-0 rounded-full",
            uploading || armed ? "bg-muted-foreground" : "animate-pulse bg-destructive",
          )}
          aria-hidden="true"
        />
        <span className="font-medium text-foreground">
          {uploading
            ? "Uploading voice note…"
            : armed
              ? mode === "record"
                ? "Ready to record voice note"
                : "Ready to dictate"
              : mode === "record"
                ? "Recording voice note"
                : dictation.state.phase === "connecting"
                  ? "Connecting dictation…"
                  : "Dictating…"}
        </span>
        {mode === "record" && recording ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatDuration(seconds)}</span>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          <div className="inline-flex rounded-full border border-border bg-muted/50 p-0.5 text-xs" role="group" aria-label="Voice mode">
            <button
              type="button"
              disabled={uploading}
              aria-pressed={mode === "record"}
              onClick={() => switchMode("record")}
              className={cn(
                "rounded-full px-2.5 py-0.5 font-medium transition-colors",
                mode === "record" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Voice note
            </button>
            <button
              type="button"
              disabled={uploading}
              aria-pressed={mode === "dictate"}
              onClick={() => switchMode("dictate")}
              className={cn(
                "rounded-full px-2.5 py-0.5 font-medium transition-colors",
                mode === "dictate" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Dictate
            </button>
          </div>

          <button
            type="button"
            disabled={uploading}
            onClick={handleCancel}
            aria-label={armed ? "Cancel voice capture" : "Discard voice capture"}
            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{armed ? "Cancel" : "Discard"}</span>
          </button>

          {armed ? (
            <button
              type="button"
              disabled={uploading}
              onClick={handleStart}
              data-voice-start=""
              className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <Mic className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{mode === "record" ? "Start recording" : "Start dictation"}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={uploading || (mode === "record" && !recording) || (mode === "dictate" && !dictatedText.trim())}
              onClick={handleAttach}
              className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {uploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : mode === "record" ? (
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              ) : (
                <Mic className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{mode === "record" ? "Attach" : "Insert"}</span>
            </button>
          )}
        </div>
      </div>

      {mode === "dictate" && dictatedText ? (
        <p className="rounded-lg border border-border/70 bg-background/70 px-3 py-1.5 text-xs text-foreground">
          {dictatedText}
        </p>
      ) : null}

      {localError ? (
        <p className="text-xs text-destructive" role="alert">
          {localError}
        </p>
      ) : null}
    </div>
  );
}
