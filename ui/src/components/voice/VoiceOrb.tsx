import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Mic, MicOff, PhoneOff } from "lucide-react";
import { WebSocketVoiceClient, type VoiceErrorDetails } from "./wsClient";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import {
  SYSTEM_DEFAULT_INPUT_ID,
  SYSTEM_DEFAULT_INPUT_VALUE,
} from "@/lib/audio-input-devices";
import {
  useChatModelOptional,
  type SessionOverridesDraft,
} from "@/contexts/ChatModelContext";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import type { VoiceSetupNeed } from "./voiceRepairRequest";
import { useGateway } from "@/gateway/hooks";
import { useVoiceConnections } from "@/hooks/useVoiceConnections";
import { useWakeLock } from "@/hooks/useWakeLock";
import {
  prepareVoiceSession,
  primeVoiceSession,
  endPreparedVoiceSession,
  reportVoiceEvent,
  type VoiceEventKind,
} from "@/gateway/voiceGatewayApi";
import { VoiceRefusalError } from "@/gateway/voiceRefusal";
import { startPreparedVoiceBotSession, endVoiceBotSession, buildVoiceBotWsUrl } from "@/gateway/voiceBotApi";
import type { VoiceStartRequest, VoiceStartResponse } from "@/gateway/voiceApi";
import { isUnavailableVoiceConnection, type UnavailableVoiceConnection } from "@/gateway/voiceSettingsApi";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OrbPhase = "idle" | "connecting" | "connected" | "disconnecting";

interface WordEntry {
  word: string;
  id: number;
  ts: number;
}

type DisconnectMode = "user-speaking" | "bot-speaking" | "idle";

const RECONNECT_WINDOW_MS = 10_000;
const RECONNECT_MAX_ATTEMPTS = 3;
const RECONNECT_BASE_DELAY_MS = 180;
const RECONNECT_MAX_DELAY_MS = 1_500;
const RECONNECT_SOUND_PATH = "/audio/reconnect-loop.mp3";

// ---------------------------------------------------------------------------
// Audio waveform ring (Canvas 2D -- no WebGL)
// ---------------------------------------------------------------------------

function useWaveformRing(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  phase: OrbPhase,
  audioLevel: number,
  size: number,
) {
  const rafRef = useRef(0);
  const audioSmoothed = useRef(0);
  const barsRef = useRef<number[]>(Array(48).fill(0));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.scale(dpr, dpr);

    let lastAudio = 0;

    function draw() {
      rafRef.current = requestAnimationFrame(draw);
      if (!ctx) return;

      const isActive = phase === "connected";
      const raw = audioLevel;

      // Smooth audio
      const alpha = raw > audioSmoothed.current ? 0.4 : 0.06;
      audioSmoothed.current += (raw - audioSmoothed.current) * alpha;
      const audio = audioSmoothed.current;

      // Update bars with decay
      const bars = barsRef.current;
      for (let i = 0; i < bars.length; i++) {
        if (isActive) {
          // Each bar gets a slightly different response
          const offset = (i / bars.length) * Math.PI * 2;
          const wave = Math.sin(Date.now() * 0.003 + offset) * 0.3 + 0.7;
          const target = audio * wave;
          bars[i] += (target - bars[i]) * 0.15;
        } else {
          bars[i] *= 0.92; // decay to zero
        }
      }

      ctx.clearRect(0, 0, size, size);

      const cx = size / 2;
      const cy = size / 2;
      const radius = size / 2 - 8;
      const barWidth = 2;
      const maxBarHeight = 14;

      for (let i = 0; i < bars.length; i++) {
        const angle = (i / bars.length) * Math.PI * 2 - Math.PI / 2;
        const barHeight = Math.max(1.5, bars[i] * maxBarHeight);

        const innerR = radius - 2;
        const outerR = radius - 2 + barHeight;

        const x1 = cx + Math.cos(angle) * innerR;
        const y1 = cy + Math.sin(angle) * innerR;
        const x2 = cx + Math.cos(angle) * outerR;
        const y2 = cy + Math.sin(angle) * outerR;

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = isActive
          ? `rgba(140, 180, 255, ${0.3 + bars[i] * 0.7})`
          : "rgba(140, 180, 255, 0.08)";
        ctx.lineWidth = barWidth;
        ctx.lineCap = "round";
        ctx.stroke();
      }

      lastAudio = audio;
    }

    draw();

    return () => cancelAnimationFrame(rafRef.current);
    // audioLevel is read via ref inside the draw loop, not via this closure
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasRef, phase, size]);

  // Keep the audio level accessible to the draw loop
  useEffect(() => {
    // audioLevel is read directly in the closure via the prop
  }, [audioLevel]);
}

// ---------------------------------------------------------------------------
// Word ticker
// ---------------------------------------------------------------------------

function WordTicker({ words, orbSize, fading }: { words: WordEntry[]; orbSize: number; fading: boolean }) {
  const visible = words.slice(-5);
  const maxActiveFontSize = Math.max(20, Math.round(orbSize * 0.18));
  const maxWidth = orbSize * 0.72;
  const lineHeight = maxActiveFontSize * 0.9;
  const clipRadius = orbSize * 0.42;

  return (
    <div
      className="absolute inset-0 flex items-center justify-center pointer-events-none select-none"
      style={{
        perspective: orbSize * 2,
        perspectiveOrigin: "center center",
      }}
    >
      <div
        className="relative"
        style={{
          height: clipRadius * 2,
          width: clipRadius * 2,
          borderRadius: "50%",
          overflow: "hidden",
          mask: "radial-gradient(circle, white 40%, transparent 70%)",
          WebkitMask: "radial-gradient(circle, white 40%, transparent 70%)",
        }}
      >
        {visible.map((entry, i) => {
          const age = visible.length - 1 - i;
          const isActive = age === 0;

          let fontSize = isActive
            ? maxActiveFontSize
            : maxActiveFontSize * Math.max(0.5, 1 - age * 0.12);
          if (isActive) {
            const estimatedWidth = entry.word.length * fontSize * 0.6;
            if (estimatedWidth > maxWidth) {
              fontSize = maxWidth / (entry.word.length * 0.6);
            }
          }

          const yOffset = -age * lineHeight;
          const zOffset = -age * 45;
          const scale = isActive ? 1 : Math.max(0.3, 1 - age * 0.2);
          const baseOpacity = isActive ? 1 : Math.max(0, 0.7 - age * 0.22);

          // Staggered fade-out: active word fades first, oldest words last
          const fadeDelay = fading ? i * 0.1 : 0;
          const fadeOpacity = fading ? 0 : baseOpacity;

          return (
            <div
              key={entry.id}
              className="absolute left-0 right-0 text-center"
              style={{
                top: "50%",
                transform: `translateY(calc(-50% + ${yOffset}px)) translateZ(${zOffset}px) scale(${fading ? scale * 0.85 : scale})`,
                opacity: fadeOpacity,
                transition: fading
                  ? `opacity 0.5s ease ${fadeDelay}s, transform 0.5s ease ${fadeDelay}s`
                  : "all 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94)",
                fontSize,
                fontWeight: 800,
                letterSpacing: "-0.03em",
                color: isActive ? "#FFDA44" : "rgba(255,255,255,0.85)",
                textShadow: isActive
                  ? "0 1px 14px rgba(255,218,68,0.4), 0 0 2px rgba(0,0,0,0.9)"
                  : "0 1px 4px rgba(0,0,0,0.6)",
                whiteSpace: "nowrap",
                lineHeight: 1.2,
              }}
            >
              {entry.word}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// CSS animation keyframes (injected once)
// ---------------------------------------------------------------------------

const STYLE_ID = "voice-orb-styles";

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    @keyframes orb-specular-drift {
      0%   { transform: translate(0%, 0%); }
      25%  { transform: translate(8%, 4%); }
      50%  { transform: translate(4%, 8%); }
      75%  { transform: translate(-4%, 3%); }
      100% { transform: translate(0%, 0%); }
    }
    @keyframes orb-specular-drift-2 {
      0%   { transform: translate(0%, 0%); }
      30%  { transform: translate(5%, -3%); }
      60%  { transform: translate(-3%, 5%); }
      100% { transform: translate(0%, 0%); }
    }
    @keyframes orb-wave-bar {
      0%, 100% { transform: scaleX(0.3); opacity: 0.2; }
      50%      { transform: scaleX(1); opacity: 0.85; }
    }
    /* Listening swirl -- a soft blurry mass that rotates slowly in the
       centre. Reads as a calm, ambient "I'm listening" without being
       literal or noisy. */
    @keyframes orb-listen-swirl {
      0%   { transform: rotate(0deg)   scale(1);    }
      50%  { transform: rotate(180deg) scale(1.08); }
      100% { transform: rotate(360deg) scale(1);    }
    }
    @keyframes orb-breathe {
      0%, 100% { transform: scale(1); }
      50%      { transform: scale(1.03); }
    }
    @keyframes orb-pulse-in {
      0%   { transform: scale(0.96); opacity: 0.7; }
      50%  { transform: scale(1.04); }
      100% { transform: scale(1); opacity: 1; }
    }
    /* ChatGPT-style cloud-and-sky orb: slow swirl of two layered cloud
       gradients that drift in opposite directions. */
    @keyframes orb-cloud-spin {
      0%   { transform: rotate(0deg) scale(1); }
      50%  { transform: rotate(180deg) scale(1.05); }
      100% { transform: rotate(360deg) scale(1); }
    }
    @keyframes orb-cloud-spin-reverse {
      0%   { transform: rotate(0deg) scale(1.1); }
      50%  { transform: rotate(-180deg) scale(0.95); }
      100% { transform: rotate(-360deg) scale(1.1); }
    }
    @keyframes orb-cloud-breathe {
      0%, 100% { transform: scale(1); opacity: 1; }
      50%      { transform: scale(1.025); opacity: 0.97; }
    }
  `;
  document.head.appendChild(style);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normaliseForm(form: {
  agentId: string;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId: string;
  ttsInstructions: string;
  ttsSpeed: number;
}): VoiceStartRequest {
  return {
    agentId: form.agentId.trim(),
    sttProvider: form.sttProvider.trim(),
    sttModel: form.sttModel.trim(),
    sttLanguage: form.sttLanguage.trim(),
    ttsProvider: form.ttsProvider.trim(),
    ttsModel: form.ttsModel.trim(),
    ttsVoiceId: form.ttsVoiceId?.trim() || undefined,
    ttsInstructions: form.ttsInstructions?.trim() || undefined,
    ttsSpeed: form.ttsSpeed !== 1.0 ? form.ttsSpeed : undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class VoiceStartCancelledError extends Error {
  constructor() {
    super("Voice call start was cancelled");
    this.name = "VoiceStartCancelledError";
  }
}

class VoiceCallSupersededError extends Error {
  constructor() {
    super("A newer call has taken this one's place.");
    this.name = "VoiceCallSupersededError";
  }
}

function assertVoiceGeneration(current: number, expected: number): void {
  if (current !== expected) throw new VoiceStartCancelledError();
}

// Build an absolute WebSocket URL from the relative path returned by /start.

// ---------------------------------------------------------------------------
// Phase-based style config
// ---------------------------------------------------------------------------

function getOrbStyles(phase: OrbPhase, audioLevel: number) {
  const audioSpread = Math.round(audioLevel * 30);
  const audioScale = 1 + audioLevel * 0.12;

  switch (phase) {
    case "idle":
      return {
        background: "radial-gradient(circle at 35% 30%, #585962 0%, #3a3c44 40%, #24262c 75%, #1a1c22 100%)",
        boxShadow: `
          inset 0 2px 3px rgba(255,255,255,0.12),
          inset 0 -3px 8px rgba(0,0,0,0.25),
          0 0 25px rgba(80,90,110,0.2),
          0 0 1px rgba(255,255,255,0.08),
          0 4px 16px rgba(0,0,0,0.4)
        `,
        transform: "scale(1)",
        border: "1px solid rgba(255,255,255,0.10)",
      };
    case "connecting":
      return {
        background: "radial-gradient(circle at 35% 30%, #4a5580 0%, #2e3860 40%, #1e2545 75%, #161c34 100%)",
        boxShadow: `
          inset 0 2px 4px rgba(150,180,255,0.18),
          inset 0 -3px 10px rgba(0,0,20,0.3),
          0 0 35px rgba(90,120,240,0.25),
          0 0 70px rgba(80,100,220,0.12),
          0 4px 20px rgba(0,0,0,0.3)
        `,
        transform: "scale(1)",
        border: "1px solid rgba(120,150,255,0.20)",
        animation: "orb-breathe 2s ease-in-out infinite",
      };
    case "connected":
      // Sky-blue + white-cloud gradient, ChatGPT-voice style. The two cloud
      // layers (rendered as sibling divs in the orb) provide the swirl.
      return {
        background:
          "radial-gradient(circle at 60% 80%, #4a90ff 0%, #6fb1ff 30%, #b9d8ff 60%, #f0f8ff 90%)",
        boxShadow: `
          inset 0 6px 18px rgba(255,255,255,0.55),
          inset 0 -8px 22px rgba(60,120,220,0.18),
          0 0 ${30 + audioSpread}px rgba(140,180,255,${0.4 + audioLevel * 0.35}),
          0 0 ${60 + audioSpread * 2}px rgba(110,160,250,${0.18 + audioLevel * 0.15}),
          0 0 ${100 + audioSpread * 3}px rgba(80,140,240,${0.08 + audioLevel * 0.08}),
          0 6px 24px rgba(40,80,160,0.18)
        `,
        transform: `scale(${audioScale})`,
        border: "1px solid rgba(255,255,255,0.55)",
        animation: "orb-cloud-breathe 4s ease-in-out infinite",
      };
    case "disconnecting":
      return {
        background: "radial-gradient(circle at 35% 30%, #50483a 0%, #38322a 40%, #24201a 75%, #1a1816 100%)",
        boxShadow: `
          inset 0 2px 3px rgba(255,210,120,0.15),
          inset 0 -3px 8px rgba(0,0,0,0.25),
          0 0 45px rgba(210,170,90,0.2),
          0 0 3px rgba(255,210,120,0.25),
          0 4px 16px rgba(0,0,0,0.4)
        `,
        transform: "scale(1)",
        border: "1px solid rgba(255,210,120,0.12)",
        animation: "orb-pulse-in 0.4s ease-out",
      };
  }
}

// ---------------------------------------------------------------------------
// VoiceOrb
// ---------------------------------------------------------------------------

export interface VoiceOrbProps {
  size?: number;
  className?: string;
  /** Automatically start the call on mount. */
  autoStart?: boolean;
  /** Called when the call ends and the orb returns to idle. */
  onDisconnected?: () => void;
  /** A tap on Voice call found something missing (no provider connected, no voice): the thread shows a card for it. */
  onSetupNeeded?: (need: VoiceSetupNeed) => void;
  /** Place the status text to the right of the orb instead of below. */
  statusRight?: boolean;
  /** Place call controls beside the orb instead of below it. */
  controlsBeside?: boolean;
  /** Chat session key -- when provided, voice uses the same Player One session as the chat. */
  sessionKey?: string;
  /** Override the agent ID from voice settings. Used by inline chat to route voice through the current agent. */
  agentId?: string;
  /** Called when the voice session is created with the backend session key. */
  onSessionCreated?: (sessionKey: string) => void;
  /** Reports an accepted caller turn through completion of spoken playback. */
  onResponseActivityChange?: (active: boolean) => void;
  /** Compatibility hint that the chat already has history. It must not
   *  trigger an agent or TTS turn when the call starts. */
  resumed?: boolean;
}

export default function VoiceOrb({ size = 200, className, autoStart, onDisconnected, onSetupNeeded, statusRight, controlsBeside, sessionKey, agentId: agentIdOverride, onSessionCreated, onResponseActivityChange, resumed }: VoiceOrbProps) {
  const waveformRef = useRef<HTMLCanvasElement>(null);

  const [phase, setPhase] = useState<OrbPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [words, setWords] = useState<WordEntry[]>([]);
  const [wordsFading, setWordsFading] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [localAudioLevel, setLocalAudioLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [userText, setUserText] = useState("");
  const [userSpeaking, setUserSpeaking] = useState(false);
  const wordIdRef = useRef(0);
  const fadingTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const fadeOutWordsRef = useRef<() => void>();
  const wordIdleTimerRef = useRef<ReturnType<typeof setTimeout>>();

  // Fade out then clear words (instead of instant removal)
  const fadeOutWords = useCallback(() => {
    setWordsFading(true);
    clearTimeout(fadingTimerRef.current);
    fadingTimerRef.current = setTimeout(() => {
      setWords([]);
      setWordsFading(false);
    }, 900); // staggered fade: ~0.5s per word + last word's 0.5s transition
  }, []);
  fadeOutWordsRef.current = fadeOutWords;

  const clientRef = useRef<WebSocketVoiceClient | null>(null);
  const clientGenerationRef = useRef<number | null>(null);
  const callRef = useRef<VoiceStartResponse | null>(null);
  const voiceBotUrlRef = useRef<string | null>(null);
  const callGenerationRef = useRef(0);
  const userStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const intentionalDisconnectRef = useRef(false);
  const reconnectingRef = useRef(false);
  const reconnectAbortRef = useRef(false);
  const reconnectWindowStartedAtRef = useRef<number | null>(null);
  const reconnectAttemptCountRef = useRef(0);
  const reconnectStableTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const reconnectAudioRef = useRef<HTMLAudioElement | null>(null);
  const reconnectTriggerRef = useRef<(reason: string) => void>(() => {});
  const userSpeakingRef = useRef(false);
  const botSpeakingRef = useRef(false);
  const latestUserTranscriptRef = useRef("");
  const recentBotWordsRef = useRef<string[]>([]);
  const finalisingCallsRef = useRef(new WeakMap<object, Promise<void>>());
  const disconnectNotifiedRef = useRef(false);
  const wasConnectedRef = useRef(false);
  const terminalHandledGenerationRef = useRef<number | null>(null);
  // The chat a failed start was recorded in, for the start's own error path.
  const failedStartSessionKeyRef = useRef<string | null>(null);
  const responseActivityRef = useRef(false);
  const onResponseActivityChangeRef = useRef(onResponseActivityChange);
  onResponseActivityChangeRef.current = onResponseActivityChange;

  // The browser voice lifecycle outlasts the gateway/model run: accepted
  // caller text can finish rendering before TTS begins. Keep one stable signal
  // across that handoff so surrounding UI does not go idle between the two.
  const setResponseActivity = useCallback((active: boolean) => {
    if (responseActivityRef.current === active) return;
    responseActivityRef.current = active;
    onResponseActivityChangeRef.current?.(active);
  }, []);

  const { settings: form, update: updateVoiceSettings } = useVoiceSettings();
  // A new call's chat is filed in the sidebar's project, as a new text chat is (none under All projects).
  const callProjectId = useProjectOptional()?.scopeProjectId;
  // Read through a ref inside the client factory: the client is built once per
  // call, and must not be rebuilt just because the mic preference changed
  // (`setInputDevice` applies that to the live call instead).
  const inputDeviceIdRef = useRef(form.recordingInputDeviceId);
  inputDeviceIdRef.current = form.recordingInputDeviceId;
  const gateway = useGateway();
  const chatModel = useChatModelOptional();
  const applyPendingSessionSettings = chatModel?.applyPendingSessionSettings;
  const confirmPendingSessionSettings = chatModel?.confirmPendingSessionSettings;
  // The pool picked for the new chat a call opens. A chat with a key of its own answers for itself.
  const newChatPoolId = sessionKey ? undefined : chatModel?.poolDraft?.poolId;
  // Read for this chat's account pool, as the call's start reads it.
  const { refresh: refreshConnections, ready } = useVoiceConnections(
    sessionKey
      ? { sessionKey }
      : { agentId: agentIdOverride || form.agentId, poolId: newChatPoolId, projectId: callProjectId },
  );

  const notifyDisconnected = useCallback(() => {
    if (disconnectNotifiedRef.current) return;
    disconnectNotifiedRef.current = true;
    onDisconnected?.();
  }, [onDisconnected]);

  // Record a voice call event as an in-line system transcript entry on the
  // call's session (errors and connection events). Ref-wrapped so the
  // long-lived WS client callbacks always see the current session.
  const reportEventRef = useRef<(
    event: VoiceEventKind,
    text?: string,
    data?: Record<string, unknown>,
    extra?: { resume?: boolean },
  ) => void>();
  reportEventRef.current = (event, text, data, extra) => {
    const key = callRef.current?.sessionKey || sessionKey;
    if (!key) return;
    // A resume names the call, so the gateway continues only the call still live on the chat.
    const call = extra?.resume && callRef.current
      ? { callId: callRef.current.callId, instanceId: callRef.current.instanceId }
      : {};
    reportVoiceEvent(gateway, { sessionKey: key, event, text, data, ...(extra?.resume ? { resume: true, ...call } : {}) });
  };

  // Debounce voice error entries (one per 30s max).
  const lastVoiceErrorSentRef = useRef(0);

  // Assistant-initiated hang-up ([hangup] tag). Ref-wrapped because the WS
  // client callbacks are baked at client creation, before stopCall exists.
  const hangupHandlerRef = useRef<() => void>();
  const terminalErrorHandlerRef = useRef<(
    message: string,
    code?: string,
    details?: VoiceErrorDetails,
  ) => void>();

  // Latest "joining a chat that already has history" flag, read at call-start
  // time. A ref so establishVoiceConnection sees the current value (and is not
  // re-created when it flips once the call adds its own messages).
  const resumedRef = useRef(resumed);
  resumedRef.current = resumed;

  // Mute is owned here (survives a reconnect that rebuilds the client). Read
  // via a ref so the value is re-applied to a freshly built client the moment
  // it connects -- a runtime restart must not silently un-mute the mic.
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  // Keep the screen awake while a voice call is active.
  useWakeLock(phase === "connecting" || phase === "connected");

  // Inject CSS keyframes
  useEffect(() => ensureStyles(), []);

  // Fade out words after 3s of no new words
  useEffect(() => {
    if (words.length === 0 || wordsFading) return;
    const latest = words[words.length - 1].ts;
    const elapsed = Date.now() - latest;
    const remaining = Math.max(0, 3000 - elapsed);
    const timer = setTimeout(() => fadeOutWords(), remaining);
    return () => clearTimeout(timer);
  }, [words, wordsFading, fadeOutWords]);

  // Cancel fade if new words arrive (track previous count to detect additions)
  const prevWordCountRef = useRef(0);
  useEffect(() => {
    if (wordsFading && words.length > prevWordCountRef.current) {
      clearTimeout(fadingTimerRef.current);
      setWordsFading(false);
    }
    prevWordCountRef.current = words.length;
  }, [words, wordsFading]);

  // Combined audio for reactivity
  const combinedAudio = Math.max(audioLevel, localAudioLevel);

  // Waveform ring
  useWaveformRing(waveformRef, phase, combinedAudio, size);

  const startReconnectSound = useCallback(() => {
    let audio = reconnectAudioRef.current;
    if (!audio) {
      audio = new Audio(RECONNECT_SOUND_PATH);
      audio.loop = true;
      audio.preload = "auto";
      audio.volume = 0.35;
      reconnectAudioRef.current = audio;
    }
    audio.currentTime = 0;
    void audio.play().catch(() => { /* autoplay can fail on strict mobile policies */ });
  }, []);

  const stopReconnectSound = useCallback(() => {
    const audio = reconnectAudioRef.current;
    if (!audio) return;
    audio.pause();
    audio.currentTime = 0;
  }, []);

  const clearOrbUiState = useCallback(() => {
    setResponseActivity(false);
    setWords([]);
    setAudioLevel(0);
    setLocalAudioLevel(0);
    setMuted(false);
    setWaiting(false);
    setUserText("");
    setUserSpeaking(false);
    setWordsFading(false);
    userSpeakingRef.current = false;
    botSpeakingRef.current = false;
    latestUserTranscriptRef.current = "";
    recentBotWordsRef.current = [];
    clearTimeout(fadingTimerRef.current);
    clearTimeout(wordIdleTimerRef.current);
    clearTimeout(userStopTimerRef.current);
  }, [setResponseActivity]);

  const endCallResources = useCallback((
    call: VoiceStartResponse | null,
    voiceBotUrl: string | null,
    // Why the call never started, when that is why it ends: the runtime
    // records it in the call's chat as a typed entry for the agent (#903).
    startFailure?: string,
  ): Promise<void> => {
    if (!call) return Promise.resolve();
    const inFlight = finalisingCallsRef.current.get(call);
    if (inFlight) return inFlight;

    const finalising = (async () => {
      const endings: Promise<unknown>[] = [];
      if (voiceBotUrl) {
        endings.push(endVoiceBotSession(gateway, {
          sessionId: call.sessionId,
          sessionKey: call.sessionKey,
          callId: call.callId,
          instanceId: call.instanceId,
        }));
      }

      if (call.sessionKey || call.callId) {
        endings.push(endPreparedVoiceSession(gateway, {
          sessionKey: call.sessionKey,
          callId: call.callId,
          instanceId: call.instanceId,
          ...(startFailure ? { startFailure } : {}),
        }));
      }
      await Promise.allSettled(endings);
    })().finally(() => {
      finalisingCallsRef.current.delete(call);
    });
    finalisingCallsRef.current.set(call, finalising);
    return finalising;
  }, [gateway]);

  const endCallResourcesRef = useRef(endCallResources);
  endCallResourcesRef.current = endCallResources;

  const discardVoiceBotAttempt = useCallback(async (
    call: VoiceStartResponse | null,
    voiceBotUrl: string | null,
  ) => {
    if (!call || !voiceBotUrl) return;
    try {
      await endVoiceBotSession(gateway, {
        sessionId: call.sessionId,
        sessionKey: call.sessionKey,
        callId: call.callId,
        instanceId: call.instanceId,
        endGatewaySession: false,
      });
    } catch { /* best-effort */ }
  }, [gateway]);

  const disconnectClientOnly = useCallback(async () => {
    const client = clientRef.current;
    clientRef.current = null;
    clientGenerationRef.current = null;
    if (!client) return;
    try {
      await client.disconnect();
    } catch { /* best-effort */ }
  }, []);

  const disconnectMode = useCallback((): DisconnectMode => {
    if (userSpeakingRef.current) return "user-speaking";
    if (botSpeakingRef.current) return "bot-speaking";
    return "idle";
  }, []);

  const sendModeSpecificReconnectActions = useCallback((mode: DisconnectMode) => {
    const client = clientRef.current;
    if (!client) return;

    if (mode === "user-speaking") {
      if (latestUserTranscriptRef.current) {
        setUserText(latestUserTranscriptRef.current.split(/\s+/).slice(-16).join(" "));
      }
      client.sendReconnectNotice("Sorry, you were briefly disconnected. Please continue.", "user-speaking");
      return;
    }

    if (mode === "bot-speaking") {
      client.sendReconnectNotice("One moment, we have just reconnected.", "bot-speaking");
      const interrupted = recentBotWordsRef.current.slice(-12).join(" ").trim();
      if (interrupted) {
        client.sendInterruptedTextContext(interrupted);
      }
      // The rest of the reply is the voice-bot's to ask for and speak (`resume-reply`); a voice-bot that cannot
      // ignores it, and the reconnect report's `resume` (recoverCall) then has the runtime continue in the chat
      // (runtime voice-resume.ts). Neither is a chat message: "Please continue where you left off." used to be sent
      // from here, shown as the operator's (2026-11-16).
      client.sendResumeReply(interrupted);
    }
  }, []);

  const buildRequestData = useCallback(() => {
    const request = normaliseForm(form);
    return {
      ...request,
      sessionKey,
      deferPrime: true,
      ...(callProjectId ? { projectId: callProjectId } : {}),
      ...(newChatPoolId ? { poolId: newChatPoolId } : {}),
      // Route the call through the agent this chat is bound to. Clear the
      // standalone form's speech overrides so the server resolves the whole
      // STT/TTS stack from that agent's validated voice configuration.
      ...(agentIdOverride
        ? {
            agentId: agentIdOverride,
            sttProvider: "",
            sttModel: "",
            ttsProvider: "",
            ttsVoiceId: "",
            ttsModel: "",
            ttsInstructions: "",
          }
        : {}),
    };
  }, [agentIdOverride, callProjectId, form, newChatPoolId, sessionKey]);

  const ensureClient = useCallback((generation: number) => {
    if (clientRef.current) {
      clientGenerationRef.current = generation;
      return clientRef.current;
    }

    const isCurrentClient = () => (
      clientRef.current === client &&
      clientGenerationRef.current === generation &&
      callGenerationRef.current === generation
    );

    const client = new WebSocketVoiceClient({
      onConnected: () => {
        if (!isCurrentClient()) return;
        clearTimeout(reconnectStableTimerRef.current);
        reconnectStableTimerRef.current = setTimeout(() => {
          reconnectWindowStartedAtRef.current = null;
          reconnectAttemptCountRef.current = 0;
        }, RECONNECT_WINDOW_MS);
        setPhase("connected");
        setError(null);
      },
      onDisconnected: () => {
        if (!isCurrentClient()) return;
        clearTimeout(reconnectStableTimerRef.current);
        if (intentionalDisconnectRef.current) {
          return;
        }
        if (reconnectingRef.current) return;
        reconnectTriggerRef.current("voice socket closed");
      },
      onError: (msg, code, details) => {
        if (!isCurrentClient()) return;
        if (intentionalDisconnectRef.current) return;
        if (details?.terminal) {
          intentionalDisconnectRef.current = true;
          reconnectAbortRef.current = true;
          reconnectingRef.current = false;
          setResponseActivity(false);
          terminalErrorHandlerRef.current?.(msg, code, details);
          return;
        }
        const isConnectionIssue = /connection|disconnect|lost|timeout|network|socket|websocket/i.test(msg);
        if (reconnectingRef.current || isConnectionIssue) {
          reconnectTriggerRef.current(msg);
          return;
        }

        // Model/LLM problems on the voice-bot side: the chat agent can't help
        // (the LLM is the broken thing). Point at the session model / Model
        // Router, then record the failure as an in-line system entry.
        if (code === "voice_llm_no_response") {
          setResponseActivity(false);
          setWaiting(true);
          reportEventRef.current?.("no-response", undefined, { code });
          return;
        }

        setResponseActivity(false);
        setError(msg);
        // Auto-dismiss transient errors after 5s so the orb recovers.
        setTimeout(() => setError((prev) => (prev === msg ? null : prev)), 5000);

        // Record the error as an in-line system transcript entry (rendered as
        // a system notice card, forwarded to the model per runtime policy).
        // This replaces the old fake-user "Voice call error" injection, which
        // kicked off a full diagnosis agent run in the middle of the call.
        // Debounce: one entry per 30 seconds while the user retries.
        const now = Date.now();
        if (now - lastVoiceErrorSentRef.current > 30_000) {
          lastVoiceErrorSentRef.current = now;
          reportEventRef.current?.("error", "Voice call error: " + msg, code ? { code } : undefined);
        }
      },
      onRemoteAudioLevel: (level) => {
        if (!isCurrentClient()) return;
        setAudioLevel(level);
      },
      onLocalAudioLevel: (level) => {
        if (!isCurrentClient()) return;
        setLocalAudioLevel(level);
      },
      onUserTranscript: (data) => {
        if (!isCurrentClient()) return;
        const text = (data.text ?? "").trim();
        if (!text) return;
        latestUserTranscriptRef.current = text;
        if (data.accepted) {
          // user-llm-text is the authoritative turn boundary. Move straight
          // into the waiting state instead of holding the final transcript for
          // 3.5s, which previously left the orb blank during the TTS handoff.
          clearTimeout(userStopTimerRef.current);
          userSpeakingRef.current = false;
          setUserSpeaking(false);
          setUserText("");
          setWaiting(true);
          setResponseActivity(true);
          return;
        }
        setUserText(text.split(/\s+/).slice(-16).join(" "));
      },
      onBotOutput: (data) => {
        if (!isCurrentClient()) return;
        const text = (data.text ?? "").trim();
        if (!text) return;
        if (data.aggregated_by === "word") {
          const words = recentBotWordsRef.current;
          words.push(text);
          if (words.length > 20) words.splice(0, words.length - 20);
          setTimeout(() => {
            const id = ++wordIdRef.current;
            setWords((prev) => [...prev.slice(-5), { word: text, id, ts: Date.now() }]);
            clearTimeout(wordIdleTimerRef.current);
            wordIdleTimerRef.current = setTimeout(() => fadeOutWordsRef.current?.(), 1500);
          }, 200);
        }
      },
      onUserStartedSpeaking: () => {
        if (!isCurrentClient()) return;
        setResponseActivity(false);
        userSpeakingRef.current = true;
        botSpeakingRef.current = false;
        clearTimeout(userStopTimerRef.current);
        setWaiting(false);
        setUserSpeaking(true);
        // Don't clear userText here -- keep previous words visible until
        // the new transcript arrives, avoiding a flash of empty space.
      },
      onUserStoppedSpeaking: () => {
        if (!isCurrentClient()) return;
        userSpeakingRef.current = false;
        // Keep the user's words visible for a few seconds so they don't
        // flash away. Only transition to "waiting" bars after the hold.
        userStopTimerRef.current = setTimeout(() => {
          setUserSpeaking(false);
          setUserText("");
          setWaiting(true);
        }, 3500);
      },
      onBotStartedSpeaking: () => {
        if (!isCurrentClient()) return;
        setResponseActivity(true);
        botSpeakingRef.current = true;
        userSpeakingRef.current = false;
        setWaiting(false);
        setUserText("");
        clearTimeout(userStopTimerRef.current);
        clearTimeout(wordIdleTimerRef.current);
      },
      onBotStoppedSpeaking: () => {
        if (!isCurrentClient()) return;
        setResponseActivity(false);
        botSpeakingRef.current = false;
        // The bot has yielded the floor — start draining the word stream
        // immediately (instead of waiting on the 1500ms-idle timer) and arm
        // the listening indicator. The Ear's render gate is
        // `phase === "connected" && waiting && words.length === 0`, so we
        // both clear `words` (via the existing fade) and set `waiting=true`
        // here. Without this, `waiting` only flipped true after a full
        // user-speak / 3.5s-hold cycle, so on the natural "bot just
        // finished, now listening" transition the indicator never showed.
        clearTimeout(wordIdleTimerRef.current);
        fadeOutWordsRef.current?.();
        setWaiting(true);
      },
      onHangup: () => {
        if (!isCurrentClient()) return;
        hangupHandlerRef.current?.();
      },
    }, { inputDeviceId: inputDeviceIdRef.current });

    clientRef.current = client;
    clientGenerationRef.current = generation;
    return client;
  }, [setResponseActivity]);

  const establishVoiceConnection = useCallback(async (
    generation: number,
    preservePreparedSessionOnFailure = false,
  ) => {
    const previousCall = callRef.current;
    const requestData = {
      ...buildRequestData(),
      // A new chat can reconnect before the parent has reflected the session
      // key returned by the first attempt. Keep using the active call's key so
      // a retry cannot prepare a second runtime session and leak the first.
      ...(preservePreparedSessionOnFailure && previousCall?.sessionKey
        ? {
            sessionKey: previousCall.sessionKey,
            callId: previousCall.callId,
            instanceId: previousCall.instanceId,
          }
        : {}),
    };

    if (!requestData.agentId) {
      throw new Error("Voice settings incomplete");
    }

    const previousVoiceBotUrl = voiceBotUrlRef.current;
    let preparedCall: VoiceStartResponse | null = null;
    let startedCall: VoiceStartResponse | null = null;
    let vbUrl: string | null = null;
    let client: WebSocketVoiceClient | null = null;
    let appliedPendingSettings: SessionOverridesDraft | null = null;
    try {
      const preparedSession = await prepareVoiceSession(gateway, requestData);
      preparedCall = {
        sessionId: "",
        sessionKey: preparedSession.sessionKey,
        callId: preparedSession.callId,
        instanceId: preparedSession.instanceId,
      };
      vbUrl = preparedSession.voiceBotUrl ?? null;
      assertVoiceGeneration(callGenerationRef.current, generation);
      if (
        preservePreparedSessionOnFailure &&
        previousCall?.instanceId &&
        preparedCall.instanceId &&
        previousCall.instanceId !== preparedCall.instanceId
      ) {
        throw new VoiceCallSupersededError();
      }
      if (
        !preservePreparedSessionOnFailure &&
        !sessionKey &&
        applyPendingSessionSettings &&
        confirmPendingSessionSettings
      ) {
        appliedPendingSettings = await applyPendingSessionSettings(preparedSession.sessionKey);
        assertVoiceGeneration(callGenerationRef.current, generation);
        if (appliedPendingSettings === null) {
          throw new Error("The selected chat model could not be applied before voice started.");
        }
      }
      if (!preservePreparedSessionOnFailure) callRef.current = preparedCall;

      if (!vbUrl) {
        throw new Error("Runtime did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the runtime.");
      }
      if (!preservePreparedSessionOnFailure) voiceBotUrlRef.current = vbUrl;

      // Prime once when the call starts. A transport recovery reuses the live
      // voice session and must not enqueue another hidden agent turn.
      if (!preservePreparedSessionOnFailure) {
        void primeVoiceSession(gateway, {
          sessionKey: preparedSession.sessionKey,
          callId: preparedSession.callId,
          instanceId: preparedSession.instanceId,
        }).catch((primeError) => {
          if (callGenerationRef.current !== generation) return;
          console.warn("[voice] agent prime failed after speech connection started", primeError);
        });
      }

      // The runtime starts the call on the voice-bot: the browser may not
      // fetch the voice-bot's own host, which is another origin on Kubernetes
      // tenants (#903). `resumed` tells the voice bot this call resumes an
      // existing conversation; its connection cues are not agent turns and
      // are never persisted.
      const startedSession = await startPreparedVoiceBotSession(gateway, {
        sessionKey: preparedSession.sessionKey,
        callId: preparedSession.callId,
        instanceId: preparedSession.instanceId,
        resumed: resumedRef.current === true,
      });
      startedCall = {
        ...startedSession,
        instanceId: startedSession.instanceId ?? preparedCall.instanceId,
      };
      assertVoiceGeneration(callGenerationRef.current, generation);

      // Store the locator before connecting. A terminal provider frame can
      // arrive immediately after the socket opens, before connect() returns.
      callRef.current = startedCall;
      voiceBotUrlRef.current = vbUrl;

      const wsUrl = startedCall.wsUrl;
      if (!wsUrl) throw new Error("No WebSocket URL in start response");

      client = ensureClient(generation);
      // A new chat stays muted until its pending picker settings are stable on
      // the prepared session. This closes the window where the user could pick
      // another model during connection and have the first utterance use the
      // earlier one. Existing/reconnecting calls keep their current mute state.
      client.enableMic(appliedPendingSettings === null ? !mutedRef.current : false);
      await client.connect(buildVoiceBotWsUrl(vbUrl, wsUrl));
      assertVoiceGeneration(callGenerationRef.current, generation);
      if (clientRef.current !== client) throw new VoiceStartCancelledError();
      if (appliedPendingSettings !== null) {
        appliedPendingSettings = await applyPendingSessionSettings?.(
          preparedSession.sessionKey,
          appliedPendingSettings,
        ) ?? null;
        assertVoiceGeneration(callGenerationRef.current, generation);
        if (appliedPendingSettings === null) {
          throw new Error("The selected chat model could not be applied before voice started.");
        }
        confirmPendingSessionSettings?.(appliedPendingSettings);
        client.enableMic(!mutedRef.current);
      }

      // Notify parent of the backend session key so the chat thread can pick it up.
      if (preparedSession.sessionKey) onSessionCreated?.(preparedSession.sessionKey);
    } catch (err) {
      if (client && clientRef.current === client) {
        await disconnectClientOnly();
      }
      if (preservePreparedSessionOnFailure) {
        await discardVoiceBotAttempt(startedCall, vbUrl);
        if (callRef.current === startedCall) callRef.current = previousCall;
        if (voiceBotUrlRef.current === vbUrl) voiceBotUrlRef.current = previousVoiceBotUrl;
      } else {
        // A start that was cancelled (hang-up, unmount, a newer start) did not
        // fail; anything else did, and the runtime records why in the chat.
        const failed = !(err instanceof VoiceStartCancelledError) && callGenerationRef.current === generation;
        const startFailure = failed ? (err instanceof Error ? err.message : String(err)) : undefined;
        const endingCall = startedCall ?? preparedCall;
        await endCallResources(endingCall, vbUrl, startFailure);
        if (startFailure && endingCall?.sessionKey) failedStartSessionKeyRef.current = endingCall.sessionKey;
        if (callRef.current === startedCall || callRef.current === preparedCall) {
          callRef.current = null;
        }
        if (voiceBotUrlRef.current === vbUrl) voiceBotUrlRef.current = null;
      }
      throw err;
    }
  }, [
    applyPendingSessionSettings,
    buildRequestData,
    confirmPendingSessionSettings,
    discardVoiceBotAttempt,
    disconnectClientOnly,
    endCallResources,
    ensureClient,
    gateway,
    onSessionCreated,
    sessionKey,
  ]);

  const recoverCall = useCallback(async (reason: string) => {
    if (intentionalDisconnectRef.current || reconnectingRef.current) return;

    const generation = callGenerationRef.current;
    reconnectingRef.current = true;
    reconnectAbortRef.current = false;
    const mode = disconnectMode();
    const activeCall = callRef.current;
    const activeVoiceBotUrl = voiceBotUrlRef.current;
    reconnectWindowStartedAtRef.current ??= Date.now();
    const deadline = reconnectWindowStartedAtRef.current + RECONNECT_WINDOW_MS;

    setPhase("connecting");
    setError(null);
    setWaiting(true);
    startReconnectSound();

    // Tell voice-bot this is a local reconnect before closing the socket. Its
    // pipeline finaliser reads this flag; disconnecting first would race it and
    // incorrectly end the runtime call we intend to preserve.
    await discardVoiceBotAttempt(activeCall, activeVoiceBotUrl);
    if (callGenerationRef.current !== generation) return;
    await disconnectClientOnly();
    if (callGenerationRef.current !== generation) return;

    let attempt = 0;
    let lastError = reason;

    while (
      callGenerationRef.current === generation &&
      !reconnectAbortRef.current &&
      reconnectAttemptCountRef.current < RECONNECT_MAX_ATTEMPTS &&
      Date.now() < deadline
    ) {
      attempt += 1;
      reconnectAttemptCountRef.current += 1;
      try {
        await establishVoiceConnection(generation, true);
        assertVoiceGeneration(callGenerationRef.current, generation);
        reconnectingRef.current = false;
        reconnectAbortRef.current = false;
        setError(null);
        setWaiting(false);
        stopReconnectSound();
        // Record the drop + recovery as an in-line system entry, then run the
        // mode-specific resume behaviour (spoken notice / continue nudge).
        reportEventRef.current?.(
          "reconnected",
          `Voice call connection dropped and reconnected (${
            mode === "user-speaking"
              ? "while the caller was speaking"
              : mode === "bot-speaking"
                ? "while the assistant was speaking"
                : "between turns"
          }).`,
          { reason, mode, attempt: reconnectAttemptCountRef.current },
          // Cut off mid-reply: the gateway starts the turn that continues it.
          { resume: mode === "bot-speaking" },
        );
        sendModeSpecificReconnectActions(mode);
        return;
      } catch (err) {
        if (err instanceof VoiceStartCancelledError) return;
        if (err instanceof VoiceCallSupersededError) {
          reconnectingRef.current = false;
          stopReconnectSound();
          await disconnectClientOnly();
          await endCallResources(activeCall, activeVoiceBotUrl);
          callRef.current = null;
          voiceBotUrlRef.current = null;
          setResponseActivity(false);
          setWaiting(false);
          setPhase("idle");
          setError(err.message);
          return;
        }
        lastError = err instanceof Error ? err.message : String(err);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const delay = Math.min(
        Math.floor(RECONNECT_BASE_DELAY_MS * Math.pow(1.7, attempt - 1)),
        RECONNECT_MAX_DELAY_MS,
        remaining,
      );
      await sleep(delay);
    }

    if (callGenerationRef.current !== generation) return;
    // Keep the reconnect guard raised while disconnecting. disconnect() fires
    // onDisconnected synchronously in some transports; lowering the guard
    // first starts a fresh recovery cycle from the teardown itself.
    reconnectAbortRef.current = true;
    stopReconnectSound();
    if (intentionalDisconnectRef.current) {
      reconnectingRef.current = false;
      return;
    }

    await disconnectClientOnly();
    await endCallResources(activeCall, activeVoiceBotUrl);
    callRef.current = null;
    voiceBotUrlRef.current = null;
    setResponseActivity(false);
    setWaiting(false);
    setPhase("idle");
    setError(
      reconnectAttemptCountRef.current >= RECONNECT_MAX_ATTEMPTS
        ? `Voice call stopped after ${RECONNECT_MAX_ATTEMPTS} reconnect attempts.`
        : lastError
          ? `Could not reconnect: ${lastError}`
          : "Could not reconnect within 10 seconds",
    );
    reconnectingRef.current = false;
  }, [
    disconnectClientOnly,
    disconnectMode,
    discardVoiceBotAttempt,
    endCallResources,
    establishVoiceConnection,
    sendModeSpecificReconnectActions,
    setResponseActivity,
    startReconnectSound,
    stopReconnectSound,
  ]);

  reconnectTriggerRef.current = (reason: string) => {
    if (reconnectingRef.current || intentionalDisconnectRef.current) return;
    void recoverCall(reason);
  };

  const stopCall = useCallback(async () => {
    const generation = ++callGenerationRef.current;
    const activeCall = callRef.current;
    const activeVoiceBotUrl = voiceBotUrlRef.current;

    intentionalDisconnectRef.current = true;
    reconnectAbortRef.current = true;
    reconnectingRef.current = false;
    reconnectWindowStartedAtRef.current = null;
    reconnectAttemptCountRef.current = 0;
    clearTimeout(reconnectStableTimerRef.current);
    stopReconnectSound();
    setPhase("disconnecting");

    await disconnectClientOnly();
    await endCallResources(activeCall, activeVoiceBotUrl);
    if (callGenerationRef.current !== generation) return;

    callRef.current = null;
    voiceBotUrlRef.current = null;
    clearOrbUiState();
    await sleep(500);
    if (callGenerationRef.current !== generation) return;
    setPhase((p) => (p === "disconnecting" ? "idle" : p));
    intentionalDisconnectRef.current = false;
  }, [clearOrbUiState, disconnectClientOnly, endCallResources, stopReconnectSound]);

  terminalErrorHandlerRef.current = (message, code, details) => {
    const generation = callGenerationRef.current;
    if (terminalHandledGenerationRef.current === generation) return;
    terminalHandledGenerationRef.current = generation;

    const safeMessage = message.trim() || "The voice provider ended the call.";
    const guidance = details?.guidance?.trim();
    const visibleMessage = guidance ? `${safeMessage} ${guidance}` : safeMessage;
    const eventSessionKey = callRef.current?.sessionKey || sessionKey;
    const targetAgentId = agentIdOverride || form.agentId;
    // The agent the call was with: the call-ended notice's "Fix voice calling" names it to that agent.
    const eventData = {
      ...(code ? { code } : {}),
      ...(details?.provider ? { provider: details.provider } : {}),
      ...(targetAgentId ? { agentId: targetAgentId } : {}),
      terminal: true,
    };
    setError(visibleMessage);

    void (async () => {
      // End both the voice-bot and runtime session before the notice lands, so
      // the live-voice marker is gone and a repair turn is an ordinary chat turn.
      // The repair is the operator's to ask for: the notice offers "Fix voice
      // calling" (cards.tsx, VoiceCallEndedNotice). The call never sends it
      // itself, because a chat turn is shown as the operator's (2026-11-16: a
      // failed call posted "Fix voice calling" as Frank's, and the agent changed
      // its own voice on it).
      await stopCall();
      if (eventSessionKey) {
        void reportVoiceEvent(gateway, {
          sessionKey: eventSessionKey,
          event: "error",
          text: `Voice call ended: ${visibleMessage}`,
          data: eventData,
        });
      }
      notifyDisconnected();
    })();
  };

  // Assistant hang-up: end the call exactly like the user pressing End,
  // with the close already marked intentional so no reconnect fires.
  hangupHandlerRef.current = () => {
    void stopCall().finally(notifyDisconnected);
  };

  const startCall = useCallback(async () => {
    disconnectNotifiedRef.current = false;
    if (!ready) {
      setError("Runtime not connected");
      return;
    }

    const targetAgentId = agentIdOverride || form.agentId;
    const generation = ++callGenerationRef.current;
    failedStartSessionKeyRef.current = null;
    intentionalDisconnectRef.current = false;
    reconnectAbortRef.current = false;
    reconnectingRef.current = false;
    reconnectWindowStartedAtRef.current = null;
    reconnectAttemptCountRef.current = 0;
    clearTimeout(reconnectStableTimerRef.current);
    stopReconnectSound();
    setResponseActivity(false);
    setPhase("connecting");
    setError(null);
    setWords([]);

    try {
      // Refresh the connections in case a provider was just connected on the Accounts page.
      const freshConnections = await refreshConnections();
      assertVoiceGeneration(callGenerationRef.current, generation);

      // Block with the setup card only when every voice provider is not connected or
      // outside this chat's pool; if an account in the pool is resting or refused for
      // another reason, let the call start run and surface the real reason.
      if (!freshConnections.some((connection) => connection.connected)) {
        const allMissingOrOutOfPool = freshConnections.every(
          (connection) =>
            isUnavailableVoiceConnection(connection) &&
            (!connection.reason ||
              connection.reason === "not-connected" ||
              (connection.reason === "not-in-pool" && !connection.lacksKind)),
        );
        if (allMissingOrOutOfPool) {
          // Voice connected, but none of it in this chat's pool: say the pool (its name only for the chat's own person).
          const notInPool = freshConnections.find(
            (connection): connection is UnavailableVoiceConnection =>
              isUnavailableVoiceConnection(connection) && connection.reason === "not-in-pool",
          );
          onSetupNeeded?.({
            kind: notInPool ? "pool" : "connect",
            ...(targetAgentId ? { agentId: targetAgentId } : {}),
            ...(notInPool?.poolName ? { poolName: notInPool.poolName } : {}),
          });
          setPhase("idle");
          notifyDisconnected();
          return;
        }
      }

      // Block if the target agent has a voice of its own turned on but none chosen. An agent that follows the voice
      // lists (`ownVoice === false`) has no voice id by design: the gateway's resolver picks from the lists.
      if (targetAgentId) {
        try {
          const configRes = await gateway.request("voice.config.get", { agentId: targetAgentId });
          assertVoiceGeneration(callGenerationRef.current, generation);
          const agentVoice = configRes?.payload as {
            config?: { ttsVoiceId?: string; ttsProvider?: string };
            ownVoice?: boolean;
          } | undefined;
          if (agentVoice?.ownVoice !== false && !agentVoice?.config?.ttsVoiceId) {
            onSetupNeeded?.({ kind: "voice", agentId: targetAgentId });
            setPhase("idle");
            notifyDisconnected();
            return;
          }
        } catch (configError) {
          if (configError instanceof VoiceStartCancelledError) throw configError;
          // voice.config.get failed, proceed and let the authoritative start
          // path return a user-facing configuration error if needed.
        }
      }

      assertVoiceGeneration(callGenerationRef.current, generation);
      await disconnectClientOnly();
      assertVoiceGeneration(callGenerationRef.current, generation);
      await establishVoiceConnection(generation);
    } catch (err) {
      if (
        err instanceof VoiceStartCancelledError ||
        callGenerationRef.current !== generation
      ) {
        return;
      }
      const errorMsg = err instanceof Error ? err.message : String(err);
      setError(errorMsg);

      // The runtime has recorded why in the call's chat, as a typed entry the
      // agent reads (voice.session.end's startFailure), not as a message in the
      // operator's name (#903). A new chat exists only because of this call,
      // so hand it to the page, which shows it as it would a started call.
      const recordedIn = failedStartSessionKeyRef.current;
      failedStartSessionKeyRef.current = null;
      if (recordedIn && !sessionKey) onSessionCreated?.(recordedIn);
      // No call was made to record it in, and this orb closes with the start: the card above the composer says why, in
      // the runtime's words when it refused. Any other error's words are for the log.
      if (!recordedIn) {
        const refused = err instanceof VoiceRefusalError;
        if (!refused) console.warn("[voice] the start failed before there was a call", err);
        onSetupNeeded?.({ kind: "refused", ...(refused ? { reason: errorMsg } : {}) });
      }

      callRef.current = null;
      voiceBotUrlRef.current = null;
      clientRef.current = null;
      clientGenerationRef.current = null;
      setResponseActivity(false);
      setPhase("idle");
      notifyDisconnected();
    }
  }, [
    agentIdOverride,
    disconnectClientOnly,
    establishVoiceConnection,
    form.agentId,
    gateway,
    notifyDisconnected,
    onSessionCreated,
    onSetupNeeded,
    ready,
    refreshConnections,
    sessionKey,
    setResponseActivity,
    stopReconnectSound,
  ]);
  const handleClick = useCallback(() => {
    if (statusRight) {
      // Chat-embedded mode: click always dismisses
      if (phase === "connected" || phase === "connecting") {
        void stopCall().finally(notifyDisconnected);
      } else {
        notifyDisconnected();
      }
      return;
    }
    if (phase === "idle") void startCall();
    else if (phase === "connected" || phase === "connecting") void stopCall();
  }, [notifyDisconnected, phase, startCall, stopCall, statusRight]);

  const toggleMute = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const client = clientRef.current;
    if (!client) return;
    const next = !muted;
    setMuted(next);
    client.enableMic(!next);  // true = mic on, false = mic off
  }, [muted]);

  // Only enumerate while a call is up: labels need microphone permission, and
  // an idle orb should hold no device subscription.
  const inputDevices = useAudioInputDevices(phase === "connected");
  // A stored device that has since been unplugged reads as the default, which
  // is also what capture falls back to.
  const selectedInputValue = inputDevices.some(
    (device) => device.deviceId === form.recordingInputDeviceId,
  )
    ? form.recordingInputDeviceId
    : SYSTEM_DEFAULT_INPUT_VALUE;

  /** Persist the choice for every voice surface AND move the live call onto it. */
  const handleInputDeviceChange = useCallback((deviceId: string) => {
    updateVoiceSettings({ recordingInputDeviceId: deviceId });
    clientRef.current?.setInputDevice(deviceId);
  }, [updateVoiceSettings]);

  // Auto-start call when autoStart transitions to true
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoStart) {
      // Reset so the next autoStart=true triggers a fresh start.
      autoStartedRef.current = false;
      return;
    }
    if (!autoStartedRef.current && phase === "idle" && ready) {
      autoStartedRef.current = true;
      void startCall();
    }
  }, [autoStart, phase, ready, startCall]);

  // Fire onDisconnected when call ends (phase returns to idle after having been connected)
  useEffect(() => {
    if (phase === "connected") {
      wasConnectedRef.current = true;
      disconnectNotifiedRef.current = false;
    } else if (phase === "idle" && wasConnectedRef.current) {
      wasConnectedRef.current = false;
      notifyDisconnected();
    }
  }, [notifyDisconnected, phase]);

  useEffect(() => {
    return () => {
      callGenerationRef.current += 1;
      intentionalDisconnectRef.current = true;
      reconnectAbortRef.current = true;
      reconnectingRef.current = false;
      reconnectWindowStartedAtRef.current = null;
      reconnectAttemptCountRef.current = 0;
      clearTimeout(reconnectStableTimerRef.current);
      setResponseActivity(false);
      stopReconnectSound();
      const client = clientRef.current;
      const activeCall = callRef.current;
      const activeVoiceBotUrl = voiceBotUrlRef.current;
      clientRef.current = null;
      clientGenerationRef.current = null;
      callRef.current = null;
      voiceBotUrlRef.current = null;
      if (client) void client.disconnect();
      if (activeCall) void endCallResourcesRef.current(activeCall, activeVoiceBotUrl);
    };
  }, [setResponseActivity, stopReconnectSound]);

  const cursor = phase === "disconnecting" ? "wait" : "pointer";
  const orbStyles = error
    ? {
        background: "radial-gradient(circle at 35% 30%, #5a3838 0%, #3c2828 40%, #261a1a 75%, #1a1414 100%)",
        boxShadow: `
          inset 0 2px 3px rgba(255,120,120,0.1),
          inset 0 -3px 8px rgba(0,0,0,0.25),
          0 0 30px rgba(200,80,80,0.15),
          0 0 1px rgba(255,120,120,0.1),
          0 4px 16px rgba(0,0,0,0.4)
        `,
        transform: "scale(1)",
        border: "1px solid rgba(255,120,120,0.15)",
      }
    : getOrbStyles(phase, combinedAudio);

  const statusText = useMemo(() => {
    // Errors are shown inside the orb, not in the status label.
    if (error) return "";
    switch (phase) {
      case "idle": return statusRight ? "" : "Tap to speak";
      case "connecting": return "Connecting";
      case "connected": return "";
      case "disconnecting": return "Ending";
    }
  }, [phase, error, statusRight]);

  return (
    <div
      className={`flex flex-col items-center ${statusRight || controlsBeside ? "relative" : ""} ${className ?? ""}`}
      style={{ userSelect: "none", gap: statusRight ? 0 : size * 0.05 }}
    >
      {/* Orb */}
      <div
        className="relative"
        style={{
          width: size,
          height: size,
          cursor,
          // Fade the orb's visual surface when muted so it reads as "paused".
          // The Pause overlay below sits ABOVE this opacity (added after the
          // closing tag) so it stays at full strength.
          opacity: muted && phase === "connected" ? 0.55 : 1,
          transition: "opacity 0.35s ease",
        }}
        onClick={handleClick}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") handleClick(); }}
        aria-label={phase === "idle" ? "Start voice call" : "End voice call"}
      >
        {/* Waveform ring (Canvas 2D) */}
        <canvas
          ref={waveformRef}
          className="absolute inset-0 pointer-events-none"
          style={{ width: size, height: size }}
        />

        {/* Main orb surface */}
        <div
          className="absolute rounded-full"
          style={{
            inset: 6,
            background: orbStyles.background,
            boxShadow: orbStyles.boxShadow,
            border: orbStyles.border,
            transform: orbStyles.transform,
            animation: orbStyles.animation,
            transition: "background 0.8s ease, box-shadow 0.3s ease, transform 0.15s ease, border 0.8s ease",
          }}
        >
          {/* Swirling cloud layer 1 (slow forward rotation). Active during
              connected state to mimic ChatGPT voice's painterly cloud swirl. */}
          <div
            className="absolute rounded-full overflow-hidden"
            style={{
              inset: 0,
              opacity: phase === "connected" ? 0.9 : 0,
              transition: "opacity 0.8s ease",
              animation: "orb-cloud-spin 28s linear infinite",
              background:
                "radial-gradient(ellipse 70% 50% at 25% 25%, rgba(255,255,255,0.85) 0%, rgba(255,255,255,0.35) 35%, transparent 70%), " +
                "radial-gradient(ellipse 55% 45% at 75% 35%, rgba(255,255,255,0.55) 0%, rgba(220,235,255,0.15) 45%, transparent 75%)",
              mixBlendMode: "screen",
              filter: "blur(3px)",
            }}
          />
          {/* Swirling cloud layer 2 (slower reverse rotation, more saturated
              blue) — drifts opposite to layer 1 for a painterly effect. */}
          <div
            className="absolute rounded-full overflow-hidden"
            style={{
              inset: 0,
              opacity: phase === "connected" ? 0.75 : 0,
              transition: "opacity 0.8s ease",
              animation: "orb-cloud-spin-reverse 42s linear infinite",
              background:
                "radial-gradient(ellipse 60% 50% at 70% 75%, rgba(70,140,240,0.55) 0%, rgba(120,170,240,0.18) 50%, transparent 80%), " +
                "radial-gradient(ellipse 45% 35% at 30% 75%, rgba(40,110,230,0.45) 0%, rgba(110,160,235,0.10) 55%, transparent 80%)",
              mixBlendMode: "multiply",
              filter: "blur(4px)",
            }}
          />
          {/* Inner highlight (top-left specular) -- slow drift */}
          <div
            className="absolute rounded-full"
            style={{
              top: "6%",
              left: "10%",
              width: "40%",
              height: "30%",
              background: "radial-gradient(ellipse at center, rgba(255,255,255,0.18) 0%, rgba(255,255,255,0.04) 50%, transparent 75%)",
              filter: "blur(3px)",
              animation: "orb-specular-drift 12s ease-in-out infinite",
            }}
          />
          {/* Secondary specular (smaller, sharper) -- slow drift, offset timing */}
          <div
            className="absolute rounded-full"
            style={{
              top: "10%",
              left: "18%",
              width: "18%",
              height: "12%",
              background: "radial-gradient(ellipse at center, rgba(255,255,255,0.25) 0%, transparent 70%)",
              filter: "blur(1.5px)",
              animation: "orb-specular-drift-2 15s ease-in-out infinite",
            }}
          />

          {/* Subtle inner border ring */}
          <div
            className="absolute rounded-full"
            style={{
              inset: 3,
              border: phase === "connected"
                ? "1px solid rgba(120,150,255,0.08)"
                : "1px solid rgba(255,255,255,0.03)",
              transition: "border 0.8s ease",
            }}
          />

          {/* Rotating conic border -- connecting state */}
          <div
            className="absolute rounded-full"
            style={{
              inset: -2,
              background: "conic-gradient(from var(--border-angle), transparent 30%, rgba(110,140,255,0.7) 50%, transparent 70%)",
              animation: "border-rotate 2.5s linear infinite",
              opacity: phase === "connecting" ? 1 : 0,
              transition: "opacity 0.4s ease",
              mask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
              WebkitMask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
              maskComposite: "exclude",
              WebkitMaskComposite: "xor",
              padding: 2,
            } as React.CSSProperties}
          />
        </div>

        {/* Error overlay -- replaces all orb content when error is set */}
        {error ? (
          <div
            className="absolute inset-0 flex items-center justify-center pointer-events-none select-none"
            style={{ zIndex: 20, padding: size * 0.15 }}
          >
            <p
              style={{
                fontSize: Math.max(11, Math.round(size * 0.07)),
                fontWeight: 600,
                color: "rgba(255, 120, 120, 0.9)",
                textShadow: "0 1px 6px rgba(0,0,0,0.7)",
                textAlign: "center",
                lineHeight: 1.35,
                maxWidth: size * 0.72,
                overflow: "hidden",
                display: "-webkit-box",
                WebkitLineClamp: 5,
                WebkitBoxOrient: "vertical",
                letterSpacing: "-0.01em",
              } as React.CSSProperties}
            >
              {error}
            </p>
          </div>
        ) : (
          <>
            {/* Centred mic for idle/connecting; mute moves to the row when connected. */}
            {(() => {
              const isVisible = phase === "idle" || phase === "connecting";
              const iconSize = size * 0.38;
              return (
                <div
                  className="absolute inset-0 flex items-center justify-center pointer-events-none"
                  style={{
                    transform: isVisible ? "scale(1)" : "scale(0.5)",
                    opacity: isVisible ? 1 : 0,
                    transition: "all 0.45s cubic-bezier(0.4, 0, 0.2, 1)",
                    zIndex: 20,
                  }}
                >
                  <Mic
                    strokeWidth={1.5}
                    style={{
                      width: iconSize,
                      height: iconSize,
                      color: "rgba(255,255,255,0.45)",
                      filter: "drop-shadow(0 2px 6px rgba(0,0,0,0.5))",
                    }}
                  />
                </div>
              );
            })()}

            {/* Listening indicator -- a soft blurry swirl drifting in the
                centre. Gently fades in after a ~1s pause so it doesn't flick
                on the moment the orb opens; fades out fast the moment the
                user starts speaking, the bot starts replying, or the orb is
                muted. */}
            {(() => {
              const show = phase === "connected" && waiting && words.length === 0 && !muted;
              const swirlSize = size * 0.45;
              return (
                <div
                  className="absolute inset-0 flex items-center justify-center pointer-events-none"
                  style={{
                    opacity: show ? 1 : 0,
                    transition: show
                      ? "opacity 0.9s ease 1s"      // gentle fade in after a 1s pause
                      : "opacity 0.15s ease 0s",    // quick fade out the moment speech / mute hits
                  }}
                >
                  <div
                    style={{
                      width: swirlSize,
                      height: swirlSize,
                      borderRadius: "50%",
                      // Asymmetric conic gradient -- when rotated, reads as a
                      // soft swirling mass rather than a uniform ring.
                      background:
                        "conic-gradient(from 0deg, " +
                          "rgba(120, 140, 200, 0) 0%, " +
                          "rgba(120, 140, 200, 0.45) 25%, " +
                          "rgba(150, 170, 230, 0.85) 45%, " +
                          "rgba(120, 140, 200, 0.55) 65%, " +
                          "rgba(120, 140, 200, 0) 100%)",
                      filter: "blur(14px)",
                      animation: show ? "orb-listen-swirl 5s linear infinite" : "none",
                    }}
                  />
                </div>
              );
            })()}

            {/* Muted-state Pause overlay -- chunky icon that bounces in when
                the operator hits mute and bounces out when they unmute. */}
            {phase === "connected" && (
              <div
                className="absolute inset-0 flex items-center justify-center pointer-events-none"
                style={{
                  transform: muted ? "scale(1)" : "scale(0.3)",
                  opacity: muted ? 1 : 0,
                  transition: muted
                    // Bounce in: ease-out-back overshoots then settles.
                    ? "transform 0.42s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.22s ease 0.05s"
                    // Bounce out: ease-in-back undershoots then collapses.
                    : "transform 0.28s cubic-bezier(0.36, 0, 0.66, -0.4), opacity 0.18s ease",
                  color: "rgba(30, 40, 80, 0.9)",
                  filter: "drop-shadow(0 2px 6px rgba(30, 40, 80, 0.25))",
                }}
              >
                <MicOff
                  strokeWidth={1.75}
                  style={{
                    width: size * 0.40,
                    height: size * 0.40,
                  }}
                />
              </div>
            )}

            {/* User speech transcript -- stays visible during the hold period after user stops.
                Hidden immediately when muted so the orb reads as "paused". */}
            {phase === "connected" && userText && words.length === 0 && !muted && (
              <div
                className="absolute inset-0 flex items-center justify-center pointer-events-none select-none"
                style={{
                  opacity: userText ? 0.85 : 0,
                  transition: "opacity 0.3s ease",
                  maskImage: "radial-gradient(ellipse 80% 80% at center, black 50%, transparent 92%)",
                  WebkitMaskImage: "radial-gradient(ellipse 80% 80% at center, black 50%, transparent 92%)",
                }}
              >
                <p
                  style={{
                    fontSize: Math.max(12, Math.round(size * 0.085)),
                    fontWeight: 500,
                    color: "rgba(45, 55, 95, 0.78)",
                    letterSpacing: "-0.01em",
                    maxWidth: size * 0.78,
                    textAlign: "center",
                    lineHeight: 1.35,
                    overflow: "hidden",
                    display: "-webkit-box",
                    WebkitLineClamp: 6,
                    WebkitBoxOrient: "vertical",
                  } as React.CSSProperties}
                >
                  {userText}
                </p>
              </div>
            )}

            {/* Words overlay -- hidden immediately when muted so the orb reads as "paused". */}
            {words.length > 0 && !muted && (
              <WordTicker words={words} orbSize={size} fading={wordsFading} />
            )}
          </>
        )}
      </div>

      {/* Status label -- errors are shown inside the orb, not here */}
      <p
        className="pointer-events-none text-white/25 whitespace-nowrap"
        style={{
          fontSize: Math.max(10, Math.round(size * 0.055)),
          fontWeight: 500,
          letterSpacing: "0.1em",
          textTransform: "uppercase",
          opacity: statusText ? 1 : 0,
          transition: "opacity 0.3s ease",
          ...(controlsBeside ? {
            position: "absolute" as const,
            left: "50%",
            bottom: size * 0.08,
            zIndex: 3,
            transform: "translateX(-50%)",
          } : statusRight ? {
            position: "absolute" as const,
            left: `calc(100% + ${size * 0.15}px)`,
            top: "50%",
            transform: "translateY(-50%)",
          } : {
            textAlign: "center" as const,
            maxWidth: size * 1.5,
            height: statusText ? Math.round(size * 0.055) + 8 : 0,
          }),
        }}
      >
        {statusText || "\u00A0"}
      </p>

      {/* Call controls: beside the orb on compact surfaces, below elsewhere. */}
      {(phase === "connected" || phase === "connecting") && (() => {
        const ctrl = Math.max(52, size * 0.26);
        const icon = Math.max(20, size * 0.11);
        const radius = size * 0.18;
        const sideGap = Math.max(12, size * 0.07);
        return (
          <div
            role="group"
            aria-label="Call controls"
            data-layout={controlsBeside ? "beside" : "below"}
            className="flex items-center justify-center"
            style={controlsBeside ? {
              position: "absolute",
              top: 0,
              left: "50%",
              width: size + (ctrl + sideGap) * 2,
              height: size,
              justifyContent: "space-between",
              pointerEvents: "none",
              transform: "translateX(-50%)",
            } : {
              gap: size * 0.07,
              marginTop: size * 0.06,
            }}
          >
            {phase === "connected" ? (
              // The caret hangs off the mute button rather than adding a third
              // control, so the beside layout keeps its two-child spacing. One
              // click goes straight to the device list: mid-call is no place
              // for a panel that only holds another control.
              <DropdownMenu>
                <div className="pointer-events-auto relative" style={{ width: ctrl, height: ctrl }}>
                  <button
                    type="button"
                    onClick={toggleMute}
                    aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                    title={muted ? "Unmute" : "Mute"}
                    className="flex items-center justify-center transition-transform duration-150 hover:scale-105 active:scale-95"
                    style={{
                      width: ctrl,
                      height: ctrl,
                      borderRadius: radius,
                      background: muted ? "rgba(214,45,40,0.16)" : "rgba(255,255,255,0.10)",
                      border: muted ? "1px solid rgba(220,80,75,0.40)" : "1px solid rgba(255,255,255,0.16)",
                      backdropFilter: "blur(10px)",
                      WebkitBackdropFilter: "blur(10px)",
                      boxShadow: "0 2px 8px rgba(0,0,0,0.22), inset 0 1px 1px rgba(255,255,255,0.10)",
                      color: muted ? "rgba(235,120,115,0.95)" : "hsl(var(--foreground) / 0.80)",
                    }}
                  >
                    {muted
                      ? <MicOff strokeWidth={2} style={{ width: icon, height: icon }} />
                      : <Mic strokeWidth={2} style={{ width: icon, height: icon }} />}
                  </button>
                  {inputDevices.length > 1 ? (
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Choose microphone"
                        title="Choose microphone"
                        // Brightness rather than scale: a transform on the
                        // trigger shifts the reference box the menu is
                        // measured against, which shows up as drift.
                        className="absolute flex items-center justify-center text-white transition-[filter] duration-150 hover:brightness-150 active:brightness-90"
                        style={{
                          right: -2,
                          bottom: -2,
                          width: Math.max(18, ctrl * 0.34),
                          height: Math.max(18, ctrl * 0.34),
                          borderRadius: 999,
                          background: "rgba(28,28,30,0.86)",
                          border: "1px solid rgba(255,255,255,0.22)",
                          backdropFilter: "blur(10px)",
                          WebkitBackdropFilter: "blur(10px)",
                        }}
                      >
                        <ChevronDown strokeWidth={2.5} style={{ width: icon * 0.5, height: icon * 0.5 }} />
                      </button>
                    </DropdownMenuTrigger>
                  ) : null}
                </div>
                {inputDevices.length > 1 ? (
                  <DropdownMenuContent
                    side="top"
                    align="start"
                    sideOffset={8}
                    collisionPadding={8}
                    onClick={(e) => e.stopPropagation()}
                    className="w-64"
                  >
                    <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                      Microphone, switches the call straight away
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={selectedInputValue}
                      onValueChange={(value) => {
                        handleInputDeviceChange(
                          value === SYSTEM_DEFAULT_INPUT_VALUE ? SYSTEM_DEFAULT_INPUT_ID : value,
                        );
                      }}
                    >
                      <DropdownMenuRadioItem value={SYSTEM_DEFAULT_INPUT_VALUE}>
                        System default
                      </DropdownMenuRadioItem>
                      {inputDevices.map((device, index) => (
                        <DropdownMenuRadioItem key={device.deviceId} value={device.deviceId}>
                          {device.label.trim() || `Microphone ${index + 1}`}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                ) : null}
              </DropdownMenu>
            ) : controlsBeside ? (
              <span aria-hidden style={{ width: ctrl, height: ctrl }} />
            ) : null}
            <button
              type="button"
              onClick={() => {
                // Mirror the orb body's handleClick — tear the call down AND
                // tell the parent. Without onDisconnected the absolute
                // voice-overlay (Thread.tsx) stays mounted whenever End is
                // hit during the "connecting" phase, because the
                // phase=>idle effect only fires onDisconnected if the call
                // ever reached "connected" (wasConnectedRef gate).
                void stopCall();
                onDisconnected?.();
              }}
              aria-label="End voice call"
              title="End voice call"
              className="pointer-events-auto flex items-center justify-center text-white transition-transform duration-150 hover:scale-105 active:scale-95"
              style={{
                width: ctrl,
                height: ctrl,
                borderRadius: radius,
                background: "linear-gradient(180deg, #ff5f57 0%, #e23b32 100%)",
                boxShadow:
                  "0 6px 16px rgba(190,38,33,0.30), 0 1px 3px rgba(0,0,0,0.22), inset 0 1px 1px rgba(255,255,255,0.30), inset 0 -3px 6px rgba(150,22,17,0.30)",
              }}
            >
              <PhoneOff strokeWidth={2.25} style={{ width: icon, height: icon }} />
            </button>
          </div>
        );
      })()}
    </div>
  );
}
