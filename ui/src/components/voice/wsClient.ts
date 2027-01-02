/**
 * WebSocket voice client for VoiceOrb.
 *
 * Replaces LiveKitVoiceClient. Connects to the Pipecat
 * FastAPIWebsocketTransport via a raw WebSocket, sends/receives
 * protobuf-framed audio and RTVI JSON messages.
 *
 * Audio path:
 *   Mic -> getUserMedia -> AudioWorklet (16kHz PCM16) -> protobuf Frame -> WS
 *   WS -> protobuf Frame -> PCM16 -> AudioWorklet playback -> speakers
 *
 * RTVI messages (transcripts, speaking events, bot output) are sent as
 * protobuf MessageFrame containing JSON, identical to what Pipecat's
 * RTVIProcessor produces.
 *
 * Portions based on @pipecat-ai/websocket-transport v1.6.1 (BSD-2-Clause).
 */

import {
  acquireAudioInput,
  activeInputIdOf,
  listAudioInputDevices,
  resolveEffectiveInputId,
  watchAudioInputDevices,
} from "@/lib/audio-input-devices";
import { Frame, AudioRawFrame, MessageFrame } from "@/lib/pipecat-ws/frames";

// ── RTVI message shape ──────────────────────────────────────────────

interface RTVIMessage {
  label?: string;
  type: string;
  id?: string;
  data?: Record<string, unknown>;
}

// ── Callbacks (same shape as LiveKitVoiceCallbacks) ─────────────────

export interface UserTranscriptData {
  text: string;
  final: boolean;
  /** True only once Pipecat has dispatched the completed turn to the agent. */
  accepted: boolean;
}

export interface VoiceErrorDetails {
  terminal?: boolean;
  provider?: string;
  guidance?: string;
}

export interface VoiceCallbacks {
  onConnected?: () => void;
  onDisconnected?: () => void;
  onReconnecting?: () => void;
  onError?: (message: string, code?: string, details?: VoiceErrorDetails) => void;
  onRemoteAudioLevel?: (level: number) => void;
  onLocalAudioLevel?: (level: number) => void;
  onBotStartedSpeaking?: () => void;
  onBotStoppedSpeaking?: () => void;
  onUserStartedSpeaking?: () => void;
  onUserStoppedSpeaking?: () => void;
  onBotOutput?: (data: { text: string; aggregated_by?: string }) => void;
  onUserTranscript?: (data: UserTranscriptData) => void;
  /** The assistant ended the call ([hangup] tag): shut down cleanly, do not reconnect. */
  onHangup?: () => void;
}

// ── AudioWorklet processor source (inline) ──────────────────────────
// Mic capture: receives Float32 audio at the AudioContext sample rate
// (16kHz), converts to PCM16 Int16Array, posts chunks.
// Based on pipecat-ai wavtools (BSD-2-Clause).

// Adaptive mic noise gate (runs in the AudioWorklet). A FIXED RMS threshold
// failed because off-axis/quiet speech dips below it and gets chopped. Instead
// we track the background noise FLOOR and open only when audio is clearly above
// it -- so it adapts to the room and your mic distance rather than guessing one
// level. A long hold keeps the gate open through quiet sentence-tails and
// pauses so it never chops mid-utterance; it closes only after you've genuinely
// stopped. Tunables: OPEN_FACTOR/OPEN_MARGIN (how far above the floor counts as
// speech) and HOLD (how long it stays open after the last speech).
// NB: volume gating still can't tell a background VOICE from yours -- that needs
// Krisp speaker isolation; this only suppresses steady ambient below your speech.
const MIC_GATE_OPEN_FACTOR = 2.5;
const MIC_GATE_OPEN_MARGIN = 0.0025;
const MIC_GATE_HOLD_SAMPLES = Math.round(16000 * 0.8); // 0.8s hold @ 16kHz

const MIC_PROCESSOR_SRC = /* js */ `
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = true;
    this.noiseFloor = 0.004; // adaptive background-RMS estimate
    this.gateHold = 0;       // samples the gate stays open after speech
    // Batch mic audio into ~64ms chunks (1024 samples at 16kHz). The render
    // quantum is 128 samples (8ms), and posting one message per quantum put
    // 125 messages/sec on the wire all the way through to ElevenLabs
    // realtime STT, which terminates the session for it ("audio data is
    // being sent too frequently"). 64ms is still far below the STT VAD
    // silence thresholds (500ms+), so turn detection is unaffected.
    this.batch = new Float32Array(1024);
    this.batchLen = 0;
  }
  flushBatch() {
    let sumSq = 0;
    for (let i = 0; i < this.batchLen; i++) sumSq += this.batch[i] * this.batch[i];
    const rms = this.batchLen ? Math.sqrt(sumSq / this.batchLen) : 0;

    // Track the background floor: ease DOWN toward quieter audio, rise only very
    // slowly so speech never drags the floor up. Clamped to a sane band.
    if (rms < this.noiseFloor) this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;
    else this.noiseFloor = this.noiseFloor * 1.0004;
    if (this.noiseFloor < 0.0008) this.noiseFloor = 0.0008;
    if (this.noiseFloor > 0.02) this.noiseFloor = 0.02;

    // Open when clearly above the floor; the long hold keeps it open through
    // quiet tails / pauses so it cannot chop mid-sentence.
    const openLevel = this.noiseFloor * ${MIC_GATE_OPEN_FACTOR} + ${MIC_GATE_OPEN_MARGIN};
    if (rms >= openLevel) this.gateHold = ${MIC_GATE_HOLD_SAMPLES};
    const open = this.gateHold > 0;
    this.gateHold = Math.max(0, this.gateHold - this.batchLen);

    const pcm16 = new ArrayBuffer(this.batchLen * 2);
    const view = new DataView(pcm16);
    for (let i = 0; i < this.batchLen; i++) {
      const s = open ? Math.max(-1, Math.min(1, this.batch[i])) : 0;
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    this.port.postMessage({ pcm16 }, [pcm16]);
    this.batchLen = 0;
  }
  process(inputs) {
    if (!this.recording) return true;
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const float32 = input[0];
    let offset = 0;
    while (offset < float32.length) {
      const take = Math.min(float32.length - offset, this.batch.length - this.batchLen);
      this.batch.set(float32.subarray(offset, offset + take), this.batchLen);
      this.batchLen += take;
      offset += take;
      if (this.batchLen === this.batch.length) this.flushBatch();
    }
    return true;
  }
}
registerProcessor("mic-processor", MicProcessor);
`;

// Playback: receives Int16Array chunks, converts to Float32, outputs.
// Handles buffering and interrupt (clear).
//
// Jitter buffer: accumulates ~100ms of audio before starting playback.
// This smooths out WebSocket delivery jitter that otherwise causes
// audible crackles when the worklet runs out of data between frames.
const PLAY_PROCESSOR_SRC = /* js */ `
class PlayProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffers = [];
    this.currentBuffer = null;
    this.currentOffset = 0;
    this.totalBuffered = 0;
    this.playing = false;
    // ~100ms at 24kHz = 2400 samples before we start draining.
    this.prebufferThreshold = 2400;
    this.port.onmessage = (e) => {
      if (e.data.event === "write") {
        const int16 = e.data.buffer;
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;
        this.buffers.push(float32);
        this.totalBuffered += float32.length;
        if (!this.playing && this.totalBuffered >= this.prebufferThreshold) {
          this.playing = true;
        }
      } else if (e.data.event === "interrupt") {
        this.buffers = [];
        this.currentBuffer = null;
        this.currentOffset = 0;
        this.totalBuffered = 0;
        this.playing = false;
        this.port.postMessage({ event: "interrupted" });
      }
    };
  }
  process(inputs, outputs) {
    const output = outputs[0][0];
    if (!output) return true;
    // Still pre-buffering -- output silence until threshold is reached.
    if (!this.playing) {
      for (let i = 0; i < output.length; i++) output[i] = 0;
      return true;
    }
    let written = 0;
    while (written < output.length) {
      if (!this.currentBuffer || this.currentOffset >= this.currentBuffer.length) {
        if (this.buffers.length === 0) {
          // Buffer underrun: flip back to pre-buffering so playback only
          // resumes once a full jitter buffer has re-accumulated. Without
          // the hysteresis, playback restarted on the very next chunk and
          // immediately ran dry again -- a rapid gap/play cycle audible as
          // crackly static whenever delivery lagged real time.
          this.playing = false;
          for (let i = written; i < output.length; i++) output[i] = 0;
          return true;
        }
        this.currentBuffer = this.buffers.shift();
        this.currentOffset = 0;
      }
      const remaining = this.currentBuffer.length - this.currentOffset;
      const needed = output.length - written;
      const toCopy = Math.min(remaining, needed);
      for (let i = 0; i < toCopy; i++) {
        output[written + i] = this.currentBuffer[this.currentOffset + i];
      }
      this.currentOffset += toCopy;
      this.totalBuffered -= toCopy;
      written += toCopy;
    }
    return true;
  }
}
registerProcessor("play-processor", PlayProcessor);
`;

// ── Protobuf helpers ────────────────────────────────────────────────

function toWebSocketBytes(bytes: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

function serializeAudio(pcm16: ArrayBuffer, sampleRate: number): Uint8Array<ArrayBuffer> {
  const frame = Frame.create({
    frame: {
      oneofKind: "audio",
      audio: {
        id: 0n,
        name: "",
        audio: new Uint8Array(pcm16),
        sampleRate,
        numChannels: 1,
      },
    },
  });
  return toWebSocketBytes(Frame.toBinary(frame));
}

function serializeMessage(msg: RTVIMessage): Uint8Array<ArrayBuffer> {
  const frame = Frame.create({
    frame: {
      oneofKind: "message",
      message: { data: JSON.stringify(msg) },
    },
  });
  return toWebSocketBytes(Frame.toBinary(frame));
}

type DeserializedFrame =
  | { type: "audio"; audio: Int16Array; sampleRate: number; numChannels: number }
  | { type: "message"; message: RTVIMessage };

async function deserializeFrame(data: Blob | ArrayBuffer): Promise<DeserializedFrame | null> {
  let bytes: Uint8Array;
  if (data instanceof Blob) {
    bytes = new Uint8Array(await data.arrayBuffer());
  } else {
    bytes = new Uint8Array(data);
  }
  const parsed = Frame.fromBinary(bytes);
  const f = parsed.frame as { oneofKind: string; audio?: AudioRawFrame; message?: MessageFrame };
  if (f.oneofKind === "audio" && f.audio) {
    const raw = f.audio.audio;
    // The protobuf Uint8Array may have an odd byteOffset which prevents
    // creating an Int16Array view directly (Int16Array requires 2-byte
    // alignment).  Copy into an aligned buffer to avoid RangeError.
    let int16: Int16Array;
    if (raw.byteOffset % 2 === 0) {
      int16 = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
    } else {
      const aligned = new Uint8Array(raw.byteLength);
      aligned.set(raw);
      int16 = new Int16Array(aligned.buffer, 0, raw.byteLength / 2);
    }
    return {
      type: "audio",
      audio: int16,
      sampleRate: f.audio.sampleRate,
      numChannels: f.audio.numChannels,
    };
  }
  if (f.oneofKind === "message" && f.message) {
    try {
      const msg = JSON.parse(f.message.data) as RTVIMessage;
      return { type: "message", message: msg };
    } catch {
      return null;
    }
  }
  return null;
}

// ── Utility: create Blob URL for inline worklet ─────────────────────

function workletUrl(source: string): string {
  const blob = new Blob([source], { type: "application/javascript" });
  return URL.createObjectURL(blob);
}

// ── WebSocketVoiceClient ────────────────────────────────────────────

const MIC_SAMPLE_RATE = 16_000;

/** What to do about a microphone the browser did not give, by the error it gave. */
function describeMicrophoneFailure(error: unknown): string {
  switch ((error as { name?: unknown } | undefined)?.name) {
    case "NotFoundError":
      return "Arc can't find a microphone. Connect one, then try again.";
    case "NotAllowedError":
      return "Arc can't use your microphone. Allow it for this page in your browser, then try again.";
    case "NotReadableError":
      return "Arc couldn't open your microphone. Another program may be using it. Close that program, then try again.";
    default:
      return "Microphone access failed";
  }
}

export class WebSocketVoiceClient {
  private callbacks: VoiceCallbacks;
  private ws: WebSocket | null = null;
  private _muted = false;
  private _disconnecting = false;
  private _connected = false;

  // Heartbeat: detect silent TCP death (no close frame)
  private _heartbeatTimer = 0;
  private _clientReadyTimer = 0;
  private static HEARTBEAT_TIMEOUT_MS = 15_000;

  // Mic capture
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micWorklet: AudioWorkletNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private localLevelRaf = 0;
  /** Operator's chosen microphone. Empty follows the OS default. */
  private preferredInputId = "";
  /** The device the live track is actually on, so a change is detectable. */
  private activeInputId: string | null = null;
  private stopInputDeviceWatch: (() => void) | null = null;
  private inputSwapInFlight = false;

  // Audio playback
  private playCtx: AudioContext | null = null;
  private playWorklet: AudioWorkletNode | null = null;
  private playAnalyser: AnalyserNode | null = null;
  private remoteLevelRaf = 0;
  private _serverSampleRate = 24_000; // updated from first audio frame
  private _acceptBotAudio = true;

  // Interrupted-text tracking
  private _ttsWords: string[] = [];
  private _botIsSpeaking = false;
  private static TTS_WORD_BUFFER = 10;

  constructor(callbacks: VoiceCallbacks, options?: { inputDeviceId?: string }) {
    this.callbacks = callbacks;
    this.preferredInputId = options?.inputDeviceId?.trim() ?? "";
  }

  async connect(wsUrl: string): Promise<void> {
    this._disconnecting = false;
    this._connected = false;
    this._acceptBotAudio = true;

    try {
      // Start playback context FIRST so early audio frames are not dropped.
      await this.startPlayback();

      // Start mic capture before opening the socket.
      await this.startMic();

      await this._setupWs(wsUrl);
    } catch (error) {
      this.cleanup();
      throw error;
    }
  }

  /** Wire up a WebSocket for a single call attempt. */
  private _setupWs(wsUrl: string): Promise<void> {
    const socket = new WebSocket(wsUrl);
    this.ws = socket;
    socket.binaryType = "arraybuffer";

    return new Promise((resolve, reject) => {
      let opened = false;
      const isCurrent = () => this.ws === socket;

      socket.onopen = () => {
        if (!isCurrent()) return;
        opened = true;
        this._connected = true;
        this.callbacks.onConnected?.();
        this.resetHeartbeat();
        this._clientReadyTimer = window.setTimeout(() => {
          if (isCurrent()) this.sendClientReady();
        }, 300);
        resolve();
      };

      socket.onclose = (ev) => {
        if (!isCurrent()) return;
        const wasConnected = this._connected;
        this._connected = false;
        this.clearHeartbeat();
        const terminal = ev.code === 4003;
        const reason = ev.reason || `Voice call ended unexpectedly (code ${ev.code})`;
        const message = terminal ? "The voice provider ended the call." : reason;
        if (!opened) {
          this.cleanup();
          reject(new Error(message));
          return;
        }
        if (this._disconnecting) {
          this.cleanup();
          this.callbacks.onDisconnected?.();
          return;
        }
        this.cleanup();
        if (wasConnected || ev.code !== 1000) {
          this.callbacks.onError?.(
            message,
            terminal ? (ev.reason || "voice_terminal_error") : undefined,
            terminal
              ? {
                  terminal: true,
                  guidance: "Check the saved voice provider and API key, then try again.",
                }
              : undefined,
          );
        }
        this.callbacks.onDisconnected?.();
      };

      socket.onerror = () => {
        if (!isCurrent()) return;
        if (!opened) {
          reject(new Error("WebSocket connection error"));
          return;
        }
        if (!this._disconnecting) this.callbacks.onError?.("WebSocket connection error");
      };

      socket.onmessage = async (ev) => {
        if (!isCurrent()) return;
        this.resetHeartbeat();
        try {
          if (typeof ev.data === "string") {
            try {
              const msg = JSON.parse(ev.data) as RTVIMessage;
              if (isCurrent()) this.dispatchRTVIMessage(msg);
            } catch { /* ignore non-JSON text */ }
            return;
          }
          const frame = await deserializeFrame(ev.data);
          if (!frame || !isCurrent()) return;
          if (frame.type === "audio") {
            this.handleAudioFrame(frame.audio, frame.sampleRate);
          } else if (frame.type === "message") {
            this.dispatchRTVIMessage(frame.message);
          }
        } catch (err) {
          console.error("[WS] frame error:", err);
        }
      };
    });
  }

  async disconnect(): Promise<void> {
    this._disconnecting = true;
    this.cleanup();
    this.callbacks.onDisconnected?.();
  }

  enableMic(enabled: boolean): void {
    this._muted = !enabled;
    if (this.micStream) {
      this.micStream.getAudioTracks().forEach((t) => { t.enabled = enabled; });
    }
  }

  get isMuted(): boolean {
    return this._muted;
  }

  /**
   * What the call says after a reconnect. `kind` names the notice, so a voice-bot that knows the call's language says
   * it in that language (voice-bot reconnect_notices.py); `text` is the English, which an older voice-bot says.
   */
  sendReconnectNotice(text: string, kind?: "user-speaking" | "bot-speaking"): void {
    if (!text.trim()) return;
    this.sendClientMessage("reconnect-notice", kind ? { text, kind } : { text });
  }

  sendInterruptedTextContext(text: string): void {
    if (!text.trim()) return;
    this.sendClientMessage("interrupted-text", { text });
  }

  /**
   * After a reconnect that cut the agent off mid-reply: a voice-bot that can
   * asks for the rest itself and speaks it (`resume-reply`, with the last words
   * the caller heard, empty when none were). An older one ignores it, and the
   * runtime's own turn is written in the chat.
   */
  sendResumeReply(heard: string): void {
    this.sendClientMessage("resume-reply", { text: heard.trim() });
  }

  // ── Mic capture ─────────────────────────────────────────────────

  private async acquireMicStream(binding = false): Promise<MediaStream> {
    const stream = await acquireAudioInput({
      preferredId: this.preferredInputId,
      // An explicit choice is binding; a device-list swap is a preference.
      binding,
      base: {
        echoCancellation: true,
        noiseSuppression: true,
        // Auto-gain OFF: AGC boosts the mic toward a target level whenever
        // input is quiet, which AMPLIFIES ambient/background up to where the
        // STT transcribes it -- the opposite of "less sensitive". With it off
        // the mic stays at natural gain, so distant/quiet sound stays quiet
        // (and below the noise gate below).
        autoGainControl: false,
      },
    });

    // A mic rebuilt on reconnect or a device switch must inherit the current
    // mute, or a runtime restart silently un-mutes (the icon stays on but
    // audio flows). The send-gate below already blocks frames; this also stops
    // the track at the source so no silence/noise reaches the STT to flap the
    // VAD.
    stream.getAudioTracks().forEach((track) => {
      track.enabled = !this._muted;
      // A yanked device ends its track. Nothing else tells us the call has
      // gone deaf, so treat it as a switch and re-acquire whatever is left.
      track.onended = () => { void this.syncInputDevice("track-ended"); };
    });
    return stream;
  }

  /** Point the live capture graph at a stream, replacing any previous source. */
  private attachMicSource(stream: MediaStream): void {
    if (!this.micCtx || !this.micWorklet || !this.micAnalyser) return;
    if (this.micSource) {
      this.micSource.disconnect();
    }
    this.micSource = this.micCtx.createMediaStreamSource(stream);
    this.micSource.connect(this.micWorklet);
    this.micSource.connect(this.micAnalyser);
  }

  private async startMic(): Promise<void> {
    try {
      // Binding: the stored preference is an explicit choice, so a call must
      // open on that microphone rather than on whatever the browser prefers.
      this.micStream = await this.acquireMicStream(true);
      this.activeInputId = activeInputIdOf(this.micStream);

      // Create AudioContext at the target sample rate; the browser
      // resamples the mic input to 16kHz automatically.
      this.micCtx = new AudioContext({ sampleRate: MIC_SAMPLE_RATE });
      await this.micCtx.audioWorklet.addModule(workletUrl(MIC_PROCESSOR_SRC));

      this.micWorklet = new AudioWorkletNode(this.micCtx, "mic-processor");

      // Receive PCM16 chunks from the worklet and send over WS.
      this.micWorklet.port.onmessage = (ev) => {
        // HARD MUTE GATE: when muted, no frame leaves the client at all -- not
        // even the silence that track.enabled=false would produce. This is the
        // single guarantee that "mic-off icon showing" == "nothing reaches the
        // bot", and it holds across a reconnect that rebuilt the mic (the
        // runtime restart that un-muted before this gate existed).
        if (this._muted) return;
        if (ev.data.pcm16 && this.ws?.readyState === WebSocket.OPEN) {
          const encoded = serializeAudio(ev.data.pcm16, MIC_SAMPLE_RATE);
          this.ws.send(encoded);
        }
      };

      this.micWorklet.connect(this.micCtx.destination); // needed for worklet to process

      // Local audio level metering
      this.micAnalyser = this.micCtx.createAnalyser();
      this.micAnalyser.fftSize = 256;

      this.attachMicSource(this.micStream);
      this.startLocalLevelMetering();
      this.stopInputDeviceWatch = watchAudioInputDevices(() => {
        void this.syncInputDevice("device-list");
      });
    } catch (err) {
      console.error("[WS] mic setup failed:", err);
      this.callbacks.onError?.(describeMicrophoneFailure(err));
    }
  }

  /**
   * Choose a microphone mid-call. Empty follows the OS default again.
   * Unconditional, so picking again after a failed switch retries rather than
   * silently doing nothing.
   */
  setInputDevice(deviceId: string): void {
    this.preferredInputId = deviceId.trim();
    void this.syncInputDevice("explicit");
  }

  /**
   * Re-acquire when the device we SHOULD be on is no longer the device we are
   * on -- the operator switched mic in the OS, unplugged a headset, or picked a
   * different one mid-call. The AudioContext, worklet and socket all stay up,
   * so only the source node is replaced and the call never breaks.
   */
  private async syncInputDevice(
    reason: "device-list" | "track-ended" | "explicit",
  ): Promise<void> {
    if (this._disconnecting || this.inputSwapInFlight) return;
    if (!this.micCtx || !this.micWorklet) return;

    if (reason === "device-list") {
      const target = resolveEffectiveInputId(
        await listAudioInputDevices(),
        this.preferredInputId,
      );
      // null means this browser will not tell us which device is default
      // (Firefox, Safari). Guessing would swap a working call onto the wrong
      // mic, so leave it alone.
      if (!target || target === this.activeInputId) return;
    }

    this.inputSwapInFlight = true;
    try {
      const next = await this.acquireMicStream(reason === "explicit");
      const previous = this.micStream;
      this.micStream = next;
      this.activeInputId = activeInputIdOf(next);
      this.attachMicSource(next);
      previous?.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
    } catch (err) {
      // Keep the existing capture rather than dropping the call: a failed
      // switch leaves the operator on the old mic, which still works.
      console.error("[WS] mic device switch failed:", err);
    } finally {
      this.inputSwapInFlight = false;
    }
  }

  // ── Audio playback ──────────────────────────────────────────────

  private async startPlayback(): Promise<void> {
    try {
      // Start at 24kHz (ElevenLabs default); will be updated on first frame
      this.playCtx = new AudioContext({ sampleRate: this._serverSampleRate });
      if (this.playCtx.state === "suspended") {
        await this.playCtx.resume();
      }

      await this.playCtx.audioWorklet.addModule(workletUrl(PLAY_PROCESSOR_SRC));
      this.playWorklet = new AudioWorkletNode(this.playCtx, "play-processor");

      // Remote audio level metering via AnalyserNode
      this.playAnalyser = this.playCtx.createAnalyser();
      this.playAnalyser.fftSize = 256;
      this.playWorklet.connect(this.playAnalyser);
      this.playAnalyser.connect(this.playCtx.destination);

      this.startRemoteLevelMetering();
    } catch (err) {
      console.error("[WS] playback setup failed:", err);
    }
  }

  private handleAudioFrame(audio: Int16Array, sampleRate: number): void {
    if (!this._acceptBotAudio) return;

    // If the server sample rate changed, recreate the playback context
    if (sampleRate && sampleRate !== this._serverSampleRate && this.playCtx) {
      this._serverSampleRate = sampleRate;
      // Sample rate changed mid-call -- rare but possible
    }

    if (!this.playWorklet) return;

    // Copy the audio data before transferring to avoid detached buffer issues
    const copy = new Int16Array(audio.length);
    copy.set(audio);
    this.playWorklet.port.postMessage(
      { event: "write", buffer: copy },
      [copy.buffer],
    );
  }

  // ── Audio level metering ────────────────────────────────────────

  private startLocalLevelMetering(): void {
    if (!this.micAnalyser) return;
    const dataArray = new Uint8Array(this.micAnalyser.frequencyBinCount);
    const measure = () => {
      this.localLevelRaf = requestAnimationFrame(measure);
      if (!this.micAnalyser) return;
      this.micAnalyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length / 255;
      this.callbacks.onLocalAudioLevel?.(avg);
    };
    measure();
  }

  private startRemoteLevelMetering(): void {
    if (!this.playAnalyser) return;
    const dataArray = new Uint8Array(this.playAnalyser.frequencyBinCount);
    const measure = () => {
      this.remoteLevelRaf = requestAnimationFrame(measure);
      if (!this.playAnalyser) return;
      this.playAnalyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length / 255;
      this.callbacks.onRemoteAudioLevel?.(avg);
    };
    measure();
  }

  // ── RTVI messages ───────────────────────────────────────────────

  private sendClientReady(): void {
    const msg: RTVIMessage = {
      label: "rtvi-ai",
      type: "client-ready",
      id: crypto.randomUUID(),
      data: {},
    };
    this.sendRTVIMessage(msg);
  }

  private sendRTVIMessage(msg: RTVIMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const encoded = serializeMessage(msg);
    this.ws.send(encoded);
  }

  private async sendInterruptedText(text: string): Promise<void> {
    this.sendInterruptedTextContext(text);
  }

  private sendClientMessage(kind: string, payload: Record<string, unknown>): void {
    const msg: RTVIMessage = {
      label: "rtvi-ai",
      type: "client-message",
      id: crypto.randomUUID(),
      data: { t: kind, d: payload },
    };
    this.sendRTVIMessage(msg);
  }

  private dispatchRTVIMessage(msg: RTVIMessage): void {
    switch (msg.type) {
      case "bot-output": {
        const text = (msg.data?.text as string) ?? "";
        if (text) {
          this.callbacks.onBotOutput?.({
            text,
            aggregated_by: msg.data?.aggregated_by as string | undefined,
          });
        }
        break;
      }
      case "user-transcription": {
        const text = (msg.data?.text as string) ?? "";
        // Filter non-speech noise (coughs, sighs, etc.) from display.
        if (text && !/^\s*\([^)]+\)\s*$/.test(text)) {
          this.callbacks.onUserTranscript?.({
            text,
            final: msg.data?.final === true,
            accepted: false,
          });
        }
        break;
      }
      case "user-llm-text": {
        const text = (msg.data?.text as string) ?? "";
        if (text) {
          this.callbacks.onUserTranscript?.({ text, final: true, accepted: true });
        }
        break;
      }
      case "bot-tts-text": {
        const word = (msg.data?.text as string) ?? "";
        if (word) {
          this._ttsWords.push(word);
          if (this._ttsWords.length > WebSocketVoiceClient.TTS_WORD_BUFFER) {
            this._ttsWords = this._ttsWords.slice(-WebSocketVoiceClient.TTS_WORD_BUFFER);
          }
        }
        break;
      }
      case "user-started-speaking":
        if (this._botIsSpeaking && this._ttsWords.length >= 3) {
          void this.sendInterruptedText(this._ttsWords.join(" "));
        }
        // Interrupt playback when user starts speaking
        this._acceptBotAudio = false;
        this.playWorklet?.port.postMessage({ event: "interrupt" });
        this.callbacks.onUserStartedSpeaking?.();
        break;
      case "user-stopped-speaking":
        // Any audio after the accepted user turn closes belongs to the next
        // response (including the send beep and hold sound).
        this._acceptBotAudio = true;
        this.callbacks.onUserStoppedSpeaking?.();
        break;
      case "bot-started-speaking":
        this._acceptBotAudio = true;
        this._botIsSpeaking = true;
        this._ttsWords = [];
        this.callbacks.onBotStartedSpeaking?.();
        break;
      case "bot-stopped-speaking":
        this._botIsSpeaking = false;
        this.callbacks.onBotStoppedSpeaking?.();
        break;
      case "hangup":
        // Assistant-initiated call end. Mark the close as intentional so the
        // imminent socket close is not treated as a connection loss (which
        // would trigger the reconnect loop).
        this._disconnecting = true;
        this.callbacks.onHangup?.();
        break;
      case "error":
      case "bot-error": {
        const errorMsg =
          (msg.data?.message as string) ||
          (msg.data?.error as string) ||
          (msg.data?.text as string) ||
          "Voice pipeline error";
        const code = typeof msg.data?.code === "string" ? msg.data.code : undefined;
        const terminal = msg.data?.terminal === true;
        const provider = typeof msg.data?.provider === "string" ? msg.data.provider : undefined;
        const guidance = typeof msg.data?.guidance === "string" ? msg.data.guidance : undefined;
        if (terminal) this._disconnecting = true;
        console.error("[WS] pipeline error:", errorMsg, code ? `(code=${code})` : "");
        this.callbacks.onError?.(errorMsg, code, { terminal, provider, guidance });
        break;
      }
      default:
        break;
    }
  }

  // ── Heartbeat ──────────────────────────────────────────────────

  private resetHeartbeat(): void {
    if (this._heartbeatTimer) clearTimeout(this._heartbeatTimer);
    this._heartbeatTimer = window.setTimeout(() => {
      // No data received for HEARTBEAT_TIMEOUT_MS -- assume dead connection.
      console.warn("[WS] heartbeat timeout, closing connection");
      this.callbacks.onError?.("Voice connection lost (no data received)");
      this.cleanup();
      this.callbacks.onDisconnected?.();
    }, WebSocketVoiceClient.HEARTBEAT_TIMEOUT_MS);
  }

  private clearHeartbeat(): void {
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = 0;
    }
  }

  // ── Cleanup ─────────────────────────────────────────────────────

  private cleanup(): void {
    this._connected = false;
    this._acceptBotAudio = true;
    this.clearHeartbeat();
    if (this._clientReadyTimer) {
      clearTimeout(this._clientReadyTimer);
      this._clientReadyTimer = 0;
    }

    // Stop animation frames
    if (this.localLevelRaf) {
      cancelAnimationFrame(this.localLevelRaf);
      this.localLevelRaf = 0;
    }
    if (this.remoteLevelRaf) {
      cancelAnimationFrame(this.remoteLevelRaf);
      this.remoteLevelRaf = 0;
    }

    // Mic cleanup
    this.stopInputDeviceWatch?.();
    this.stopInputDeviceWatch = null;
    this.activeInputId = null;
    if (this.micWorklet) {
      this.micWorklet.disconnect();
      this.micWorklet = null;
    }
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micAnalyser) {
      this.micAnalyser.disconnect();
      this.micAnalyser = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      this.micStream = null;
    }
    if (this.micCtx) {
      void this.micCtx.close();
      this.micCtx = null;
    }

    // Playback cleanup
    if (this.playWorklet) {
      this.playWorklet.disconnect();
      this.playWorklet = null;
    }
    if (this.playAnalyser) {
      this.playAnalyser.disconnect();
      this.playAnalyser = null;
    }
    if (this.playCtx) {
      void this.playCtx.close();
      this.playCtx = null;
    }

    // WebSocket cleanup
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
      this.ws = null;
    }
  }
}
