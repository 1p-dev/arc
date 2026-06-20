import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Mic, MicOff, PhoneOff } from "lucide-react";
import { WebSocketVoiceClient } from "./wsClient";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useVoiceSendRef } from "@/contexts/VoiceSendContext";
import { useGateway } from "@/gateway/hooks";
import { useVoiceCredentials } from "@/hooks/useVoiceCredentials";
import { useWakeLock } from "@/hooks/useWakeLock";
import { prepareVoiceSession, endPreparedVoiceSession, reportVoiceEvent, type VoiceEventKind } from "@/gateway/voiceGatewayApi";
import { startPreparedVoiceBotSession, endVoiceBotSession, buildVoiceBotWsUrl } from "@/gateway/voiceBotApi";
import type { VoiceStartRequest, VoiceStartResponse } from "@/gateway/voiceApi";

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
  voiceModelProvider: string;
  voiceModel: string;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  sttCredentialId: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId: string;
  ttsInstructions: string;
  ttsSpeed: number;
  ttsCredentialId: string;
}): VoiceStartRequest {
  return {
    agentId: form.agentId.trim(),
    voiceModelProvider: form.voiceModelProvider.trim() || undefined,
    voiceModel: form.voiceModel.trim() || undefined,
    sttProvider: form.sttProvider.trim(),
    sttModel: form.sttModel.trim(),
    sttLanguage: form.sttLanguage.trim(),
    sttCredentialId: form.sttCredentialId?.trim() || undefined,
    ttsProvider: form.ttsProvider.trim(),
    ttsModel: form.ttsModel.trim(),
    ttsVoiceId: form.ttsVoiceId?.trim() || undefined,
    ttsInstructions: form.ttsInstructions?.trim() || undefined,
    ttsSpeed: form.ttsSpeed !== 1.0 ? form.ttsSpeed : undefined,
    ttsCredentialId: form.ttsCredentialId?.trim() || undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  /** Place the status text to the right of the orb instead of below. */
  statusRight?: boolean;
  /** Chat session key -- when provided, voice uses the same EasyClaw session as the chat. */
  sessionKey?: string;
  /** Override the agent ID from voice settings. Used by inline chat to route voice through the current agent. */
  agentId?: string;
  /** Called when the voice session is created with the backend session key. */
  onSessionCreated?: (sessionKey: string) => void;
  /** True when joining a chat that already has history -- the voice-bot then
   *  greets with a short "Listening." instead of the full connection line. */
  resumed?: boolean;
}

export default function VoiceOrb({ size = 200, className, autoStart, onDisconnected, statusRight, sessionKey, agentId: agentIdOverride, onSessionCreated, resumed }: VoiceOrbProps) {
  const waveformRef = useRef<HTMLCanvasElement>(null);
  const navigate = useNavigate();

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
  const callRef = useRef<VoiceStartResponse | null>(null);
  const voiceBotUrlRef = useRef<string | null>(null);
  const userStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const intentionalDisconnectRef = useRef(false);
  const reconnectingRef = useRef(false);
  const reconnectAbortRef = useRef(false);
  const reconnectAudioRef = useRef<HTMLAudioElement | null>(null);
  const reconnectTriggerRef = useRef<(reason: string) => void>(() => {});
  const userSpeakingRef = useRef(false);
  const botSpeakingRef = useRef(false);
  const latestUserTranscriptRef = useRef("");
  const recentBotWordsRef = useRef<string[]>([]);

  const { settings: form } = useVoiceSettings();
  const gateway = useGateway();
  const voiceSendRef = useVoiceSendRef();
  const { refresh: refreshCredentials, ready } = useVoiceCredentials();

  // Record a voice call event as an in-line system transcript entry on the
  // call's session (errors, drops, interruptions). Ref-wrapped so the
  // long-lived WS client callbacks always see the current session.
  const reportEventRef = useRef<(event: VoiceEventKind, text?: string, data?: Record<string, unknown>) => void>();
  reportEventRef.current = (event, text, data) => {
    const key = callRef.current?.sessionKey || sessionKey;
    if (key) reportVoiceEvent(gateway, { sessionKey: key, event, text, data });
  };

  // Debounce voice error entries (one per 30s max) and interruption entries
  // (one per 5s -- VAD can flap on a single interjection).
  const lastVoiceErrorSentRef = useRef(0);
  const lastInterruptionSentRef = useRef(0);

  // Assistant-initiated hang-up ([hangup] tag). Ref-wrapped because the WS
  // client callbacks are baked at client creation, before stopCall exists.
  const hangupHandlerRef = useRef<() => void>();

  // Track setup prompts so we only block once per missing item.
  const promptedCredentialsRef = useRef(false);

  // Latest "joining a chat that already has history" flag, read at call-start
  // time. A ref so establishVoiceConnection sees the current value (and is not
  // re-created when it flips once the call adds its own messages).
  const resumedRef = useRef(resumed);
  resumedRef.current = resumed;

  // Mute is owned here (survives a reconnect that rebuilds the client). Read
  // via a ref so the value is re-applied to a freshly built client the moment
  // it connects -- a gateway restart must not silently un-mute the mic.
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
  }, []);

  const endCallResources = useCallback(async (call: VoiceStartResponse | null, voiceBotUrl: string | null) => {
    if (call && voiceBotUrl) {
      try {
        await endVoiceBotSession(voiceBotUrl, {
          sessionId: call.sessionId,
          sessionKey: call.sessionKey,
          callId: call.callId,
        });
      } catch { /* ignore */ }
    }

    if (call?.sessionKey || call?.callId) {
      try {
        await endPreparedVoiceSession(gateway, {
          sessionKey: call?.sessionKey,
          callId: call?.callId,
        });
      } catch { /* ignore */ }
    }
  }, [gateway]);

  const disconnectClientOnly = useCallback(async () => {
    const client = clientRef.current;
    clientRef.current = null;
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
      client.sendReconnectNotice("Sorry, you were briefly disconnected. Please continue.");
      return;
    }

    if (mode === "bot-speaking") {
      client.sendReconnectNotice("One moment, we have just reconnected.");
      const interrupted = recentBotWordsRef.current.slice(-12).join(" ").trim();
      if (interrupted) {
        client.sendInterruptedTextContext(interrupted);
      }
      voiceSendRef.current?.(
        "Please continue where you left off.",
        "Voice was briefly disconnected while you were speaking. Continue naturally from where you left off. Keep it concise.",
        "Voice reconnect: continue",
      );
    }
  }, [voiceSendRef]);

  const buildRequestData = useCallback(() => ({
    ...normaliseForm(form),
    sessionKey,
    // Route the call through the agent this chat is bound to (Thread passes
    // the current agent), clearing the form's TTS overrides so the
    // server-side per-agent voice config takes effect. The per-session voice
    // LLM override (voiceModel in settings) keeps calls on a fast
    // non-reasoning model regardless of the agent's default. When the user
    // has an OpenAI key configured, also switch on Realtime mode — the
    // voice-bot uses OpenAI's unified audio model (gpt-realtime) for ~250ms
    // TTFT instead of the ~2-7s STT→LLM→TTS chain.
    ...(agentIdOverride
      ? { agentId: agentIdOverride, ttsVoiceId: "", ttsModel: "", ttsInstructions: "" }
      : {}),
    realtimeMode: form.sttProvider === "openai" || form.ttsProvider === "openai",
    realtimeVoice: form.ttsVoiceId || undefined,
  }), [agentIdOverride, form, sessionKey]);

  const ensureClient = useCallback(() => {
    if (clientRef.current) return clientRef.current;

    const client = new WebSocketVoiceClient({
      onConnected: () => {
        setPhase("connected");
        setError(null);
      },
      onDisconnected: () => {
        if (intentionalDisconnectRef.current) {
          setPhase("idle");
          return;
        }
        if (reconnectingRef.current) return;
        reconnectTriggerRef.current("voice socket closed");
      },
      onError: (msg, code) => {
        if (intentionalDisconnectRef.current) return;
        const isConnectionIssue = /connection|disconnect|lost|timeout|network|socket|websocket/i.test(msg);
        if (reconnectingRef.current || isConnectionIssue) {
          reconnectTriggerRef.current(msg);
          return;
        }

        // Model/LLM problems on the voice-bot side: the chat agent can't help
        // (the LLM is the broken thing). Show a persistent toast that points
        // the user at the voice settings page, and record the failure as an
        // in-line system entry on the session.
        if (code === "voice_llm_no_response") {
          toast.error("Voice can't reach the language model.", {
            description: "Check the model on the voice settings page, or reset to defaults.",
            duration: 12_000,
            action: {
              label: "Voice settings",
              onClick: () => navigate("/voice"),
            },
          });
          reportEventRef.current?.("no-response", undefined, { code });
          return;
        }

        setError(msg);
        // Auto-dismiss transient errors after 5s so the orb recovers.
        setTimeout(() => setError((prev) => (prev === msg ? null : prev)), 5000);

        // Record the error as an in-line system transcript entry (rendered as
        // a system notice card, forwarded to the model per gateway policy).
        // This replaces the old fake-user "Voice call error" injection, which
        // kicked off a full diagnosis agent run in the middle of the call.
        // Debounce: one entry per 30 seconds while the user retries.
        const now = Date.now();
        if (now - lastVoiceErrorSentRef.current > 30_000) {
          lastVoiceErrorSentRef.current = now;
          reportEventRef.current?.("error", "Voice call error: " + msg, code ? { code } : undefined);
        }
      },
      onRemoteAudioLevel: (level) => setAudioLevel(level),
      onLocalAudioLevel: (level) => setLocalAudioLevel(level),
      onUserTranscript: (data) => {
        const text = (data.text ?? "").trim();
        if (!text) return;
        latestUserTranscriptRef.current = text;
        setUserText(text.split(/\s+/).slice(-16).join(" "));
      },
      onBotOutput: (data) => {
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
        // Caller interrupted the assistant mid-reply: record it as an in-line
        // system entry (timeline only -- the voice-bot separately injects
        // interruption context into the next voice turn). Debounced because
        // VAD can flap repeatedly on a single interjection.
        if (botSpeakingRef.current) {
          const now = Date.now();
          if (now - lastInterruptionSentRef.current > 5_000) {
            lastInterruptionSentRef.current = now;
            const interrupted = recentBotWordsRef.current.slice(-12).join(" ").trim();
            reportEventRef.current?.(
              "interrupted",
              interrupted
                ? `Caller interrupted the assistant while it was saying: "${interrupted}"`
                : undefined,
              interrupted ? { interruptedText: interrupted } : undefined,
            );
          }
        }
        userSpeakingRef.current = true;
        botSpeakingRef.current = false;
        clearTimeout(userStopTimerRef.current);
        setWaiting(false);
        setUserSpeaking(true);
        // Don't clear userText here -- keep previous words visible until
        // the new transcript arrives, avoiding a flash of empty space.
      },
      onUserStoppedSpeaking: () => {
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
        botSpeakingRef.current = true;
        userSpeakingRef.current = false;
        setWaiting(false);
        setUserText("");
        clearTimeout(userStopTimerRef.current);
        clearTimeout(wordIdleTimerRef.current);
      },
      onBotStoppedSpeaking: () => {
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
        hangupHandlerRef.current?.();
      },
    });

    clientRef.current = client;
    return client;
  }, [navigate]);

  const establishVoiceConnection = useCallback(async () => {
    const requestData = buildRequestData();

    if (!requestData.agentId || !requestData.sttProvider || !requestData.ttsProvider) {
      throw new Error("Voice settings incomplete");
    }

    const preparedSession = await prepareVoiceSession(gateway, requestData);
    const vbUrl = preparedSession.voiceBotUrl;
    if (!vbUrl) {
      throw new Error("Gateway did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the gateway.");
    }

    const preparedPayload: Record<string, unknown> = {
      ...(preparedSession.session ?? {}),
      ...(preparedSession.runtime ?? {}),
    };
    if ((requestData as { realtimeMode?: boolean }).realtimeMode) preparedPayload.realtimeMode = true;
    // Rejoining a chat with existing history -> short "Listening." greeting.
    if (resumedRef.current) preparedPayload.resumed = true;
    if ((requestData as { realtimeVoice?: string }).realtimeVoice) {
      preparedPayload.realtimeVoice = (requestData as { realtimeVoice?: string }).realtimeVoice;
    }
    if (preparedSession.gatewayId) preparedPayload.gatewayId = preparedSession.gatewayId;
    if (preparedSession.voiceToken) preparedPayload.voiceToken = preparedSession.voiceToken;
    if (preparedSession.voiceExpires) preparedPayload.voiceExpires = preparedSession.voiceExpires;

    let startedCall: VoiceStartResponse | null = null;
    try {
      startedCall = await startPreparedVoiceBotSession(vbUrl, {
        preparedSession: true,
        body: preparedPayload,
      });

      const wsUrl = startedCall.wsUrl;
      if (!wsUrl) throw new Error("No WebSocket URL in start response");

      const client = ensureClient();
      // Apply the current mute BEFORE connecting so the freshly built mic
      // starts in the right state (a reconnect while muted must stay muted).
      client.enableMic(!mutedRef.current);
      await client.connect(buildVoiceBotWsUrl(vbUrl, wsUrl));

      callRef.current = startedCall;
      voiceBotUrlRef.current = vbUrl;

      // Notify parent of the backend session key so the chat thread can pick it up.
      if (preparedSession.sessionKey) onSessionCreated?.(preparedSession.sessionKey);
    } catch (err) {
      await endCallResources(startedCall, vbUrl);
      throw err;
    }
  }, [buildRequestData, endCallResources, ensureClient, gateway, onSessionCreated]);

  const recoverCall = useCallback(async (reason: string) => {
    if (intentionalDisconnectRef.current || reconnectingRef.current) return;

    reconnectingRef.current = true;
    reconnectAbortRef.current = false;
    const mode = disconnectMode();

    setPhase("connecting");
    setError(null);
    setWaiting(true);
    startReconnectSound();

    await disconnectClientOnly();

    const deadline = Date.now() + RECONNECT_WINDOW_MS;
    let attempt = 0;
    let lastError = reason;

    while (!reconnectAbortRef.current && Date.now() < deadline) {
      attempt += 1;
      try {
        await establishVoiceConnection();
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
          { reason, mode, attempt },
        );
        sendModeSpecificReconnectActions(mode);
        return;
      } catch (err) {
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

    reconnectingRef.current = false;
    stopReconnectSound();
    if (reconnectAbortRef.current || intentionalDisconnectRef.current) return;

    await disconnectClientOnly();
    callRef.current = null;
    voiceBotUrlRef.current = null;
    setWaiting(false);
    setPhase("idle");
    setError(lastError ? `Could not reconnect: ${lastError}` : "Could not reconnect within 10 seconds");
  }, [
    disconnectClientOnly,
    disconnectMode,
    establishVoiceConnection,
    sendModeSpecificReconnectActions,
    startReconnectSound,
    stopReconnectSound,
  ]);

  reconnectTriggerRef.current = (reason: string) => {
    if (reconnectingRef.current || intentionalDisconnectRef.current) return;
    void recoverCall(reason);
  };

  const stopCall = useCallback(async () => {
    const activeCall = callRef.current;
    const activeVoiceBotUrl = voiceBotUrlRef.current;

    intentionalDisconnectRef.current = true;
    reconnectAbortRef.current = true;
    reconnectingRef.current = false;
    stopReconnectSound();
    setPhase("disconnecting");

    await disconnectClientOnly();
    await endCallResources(activeCall, activeVoiceBotUrl);

    callRef.current = null;
    voiceBotUrlRef.current = null;
    clearOrbUiState();
    setTimeout(() => {
      setPhase((p) => (p === "disconnecting" ? "idle" : p));
      intentionalDisconnectRef.current = false;
    }, 500);
  }, [clearOrbUiState, disconnectClientOnly, endCallResources, stopReconnectSound]);

  // Assistant hang-up: end the call exactly like the user pressing End,
  // with the close already marked intentional so no reconnect fires.
  hangupHandlerRef.current = () => {
    void stopCall();
    onDisconnected?.();
  };

  const startCall = useCallback(async () => {
    if (!ready) {
      setError("Gateway not connected");
      return;
    }

    // Refresh credentials in case they were just saved via the voice_setup tool.
    const freshCredentials = await refreshCredentials();
    // If still no voice credentials, ask the agent to run the setup guide (once).
    if (freshCredentials.length === 0 && !promptedCredentialsRef.current) {
      promptedCredentialsRef.current = true;
      voiceSendRef.current?.(
        "Set up voice calling",
        "The user tapped the voice call button but no voice API keys are configured. " +
          "Load the voice-setup skill now with skills_load({ skill: \"voice-setup\" }) and follow it to walk them through setup. " +
          "Let them know you are configuring voice and guide them through getting an API key.",
        "Set up voice calling",
      );
      onDisconnected?.();
      return;
    }
    // Reset if credentials now exist.
    if (freshCredentials.length > 0) promptedCredentialsRef.current = false;

    // Block if the target agent has no voice configured. Prompt once per session.
    const targetAgentId = agentIdOverride || form.agentId;
    if (targetAgentId) {
      try {
        const configRes = await gateway.request("voice.config.get", { agentId: targetAgentId });
        const agentConfig = (configRes?.payload as { config?: { ttsVoiceId?: string } } | undefined)?.config;
        if (!agentConfig?.ttsVoiceId) {
          voiceSendRef.current?.(
            "Pick a voice",
            "The user tapped the voice call button but agent \"" + targetAgentId + "\" has no voice assigned. " +
              "Use voice_setup(action: \"list_voices\", provider: \"elevenlabs\") to list available voices, " +
              "then ask the user which one they want. Once they pick, call " +
              "voice_setup(action: \"set_voice\", agentId: \"" + targetAgentId + "\", ttsVoiceId: \"<id>\", ttsVoiceName: \"<name>\"). " +
              "You MUST include agentId. " +
              "They can also preview voices with audio samples in the agent details page under the Voice tab.",
            "Pick a voice for " + targetAgentId,
          );
          onDisconnected?.();
          return;
        }
      } catch { /* voice.config.get failed, proceed anyway */ }
    }

    intentionalDisconnectRef.current = false;
    reconnectAbortRef.current = false;
    reconnectingRef.current = false;
    stopReconnectSound();
    setPhase("connecting");
    setError(null);
    setWords([]);

    try {
      await disconnectClientOnly();
      await establishVoiceConnection();
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      setError(errorMsg);

      // Send error into the chat so the agent can help diagnose it.
      // Debounce: only send once per 30 seconds to avoid spam on retries.
      const now = Date.now();
      if (now - lastVoiceErrorSentRef.current > 30_000) {
        lastVoiceErrorSentRef.current = now;
        voiceSendRef.current?.(
          "Voice call failed to start",
          "The voice call failed to start with error: " + JSON.stringify(errorMsg) + ". " +
            "Ask the user if they'd like diagnostics, use the voice_setup tool to diagnose. Start with voice_setup(action: \"get_config\") to check " +
            "credentials and voice configuration. Do NOT run shell commands or guess at infrastructure — " +
            "use the tool. If you need the full setup flow, load the voice-setup skill with skills_load({ skill: \"voice-setup\" }). " +
            "Give the user a short, clear explanation of what went wrong and what to do next.",
          "Voice error: " + errorMsg,
        );
      }

      callRef.current = null;
      voiceBotUrlRef.current = null;
      clientRef.current = null;
      setPhase("idle");
    }
  }, [
    agentIdOverride,
    disconnectClientOnly,
    establishVoiceConnection,
    form.agentId,
    gateway,
    onDisconnected,
    ready,
    refreshCredentials,
    stopReconnectSound,
    voiceSendRef,
  ]);
  const handleClick = useCallback(() => {
    if (statusRight) {
      // Chat-embedded mode: click always dismisses
      if (phase === "connected" || phase === "connecting") void stopCall();
      onDisconnected?.();
      return;
    }
    if (phase === "idle") void startCall();
    else if (phase === "connected" || phase === "connecting") void stopCall();
  }, [phase, startCall, stopCall, statusRight, onDisconnected]);

  const toggleMute = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const client = clientRef.current;
    if (!client) return;
    const next = !muted;
    setMuted(next);
    client.enableMic(!next);  // true = mic on, false = mic off
  }, [muted]);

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
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (phase === "connected") {
      wasConnectedRef.current = true;
    } else if (phase === "idle" && wasConnectedRef.current) {
      wasConnectedRef.current = false;
      onDisconnected?.();
    }
  }, [phase, onDisconnected]);

  useEffect(() => {
    return () => {
      intentionalDisconnectRef.current = true;
      reconnectAbortRef.current = true;
      reconnectingRef.current = false;
      stopReconnectSound();
      const client = clientRef.current;
      if (client) void client.disconnect();
    };
  }, [stopReconnectSound]);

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
      className={`flex flex-col items-center ${statusRight ? "relative" : ""} ${className ?? ""}`}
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
        className="text-white/25 whitespace-nowrap"
        style={{
          fontSize: Math.max(10, Math.round(size * 0.055)),
          fontWeight: 500,
          letterSpacing: "0.1em",
          textTransform: "uppercase",
          opacity: statusText ? 1 : 0,
          transition: "opacity 0.3s ease",
          ...(statusRight ? {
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

      {/* Call controls below the orb: mute (once connected) + end. */}
      {(phase === "connected" || phase === "connecting") && (() => {
        const ctrl = Math.max(52, size * 0.26);
        const icon = Math.max(20, size * 0.11);
        const radius = size * 0.18;
        return (
          <div className="flex items-center justify-center" style={{ gap: size * 0.07, marginTop: size * 0.06 }}>
            {phase === "connected" && (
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
            )}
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
              className="flex items-center justify-center text-white transition-transform duration-150 hover:scale-105 active:scale-95"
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
