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

import { Frame, AudioRawFrame, MessageFrame } from "@/lib/pipecat-ws/frames";

// ── RTVI message shape ──────────────────────────────────────────────

interface RTVIMessage {
  label?: string;
  type: string;
  id?: string;
  data?: Record<string, unknown>;
}

// ── Callbacks (same shape as LiveKitVoiceCallbacks) ─────────────────

export interface VoiceCallbacks {
  onConnected?: () => void;
  onDisconnected?: () => void;
  onError?: (message: string) => void;
  onRemoteAudioLevel?: (level: number) => void;
  onLocalAudioLevel?: (level: number) => void;
  onBotStartedSpeaking?: () => void;
  onBotStoppedSpeaking?: () => void;
  onUserStartedSpeaking?: () => void;
  onUserStoppedSpeaking?: () => void;
  onBotOutput?: (data: { text: string; aggregated_by?: string }) => void;
  onUserTranscript?: (data: { text: string }) => void;
}

// ── AudioWorklet processor source (inline) ──────────────────────────
// Mic capture: receives Float32 audio at the AudioContext sample rate
// (16kHz), converts to PCM16 Int16Array, posts chunks.
// Based on pipecat-ai wavtools (BSD-2-Clause).

const MIC_PROCESSOR_SRC = /* js */ `
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = true;
  }
  process(inputs) {
    if (!this.recording) return true;
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const float32 = input[0];
    const pcm16 = new ArrayBuffer(float32.length * 2);
    const view = new DataView(pcm16);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    this.port.postMessage({ pcm16 }, [pcm16]);
    return true;
  }
}
registerProcessor("mic-processor", MicProcessor);
`;

// Playback: receives Int16Array chunks, converts to Float32, outputs.
// Handles buffering and interrupt (clear).
const PLAY_PROCESSOR_SRC = /* js */ `
class PlayProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffers = [];
    this.currentBuffer = null;
    this.currentOffset = 0;
    this.port.onmessage = (e) => {
      if (e.data.event === "write") {
        const int16 = e.data.buffer;
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;
        this.buffers.push(float32);
      } else if (e.data.event === "interrupt") {
        this.buffers = [];
        this.currentBuffer = null;
        this.currentOffset = 0;
        this.port.postMessage({ event: "interrupted" });
      }
    };
  }
  process(inputs, outputs) {
    const output = outputs[0][0];
    if (!output) return true;
    let written = 0;
    while (written < output.length) {
      if (!this.currentBuffer || this.currentOffset >= this.currentBuffer.length) {
        if (this.buffers.length === 0) {
          // Silence for the rest of the frame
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
      written += toCopy;
    }
    return true;
  }
}
registerProcessor("play-processor", PlayProcessor);
`;

// ── Protobuf helpers ────────────────────────────────────────────────

function serializeAudio(pcm16: ArrayBuffer, sampleRate: number): Uint8Array {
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
  return Frame.toBinary(frame);
}

function serializeMessage(msg: RTVIMessage): Uint8Array {
  const frame = Frame.create({
    frame: {
      oneofKind: "message",
      message: { data: JSON.stringify(msg) },
    },
  });
  return Frame.toBinary(frame);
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

export class WebSocketVoiceClient {
  private callbacks: VoiceCallbacks;
  private ws: WebSocket | null = null;
  private _muted = false;

  // Mic capture
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micWorklet: AudioWorkletNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private localLevelRaf = 0;

  // Audio playback
  private playCtx: AudioContext | null = null;
  private playWorklet: AudioWorkletNode | null = null;
  private playAnalyser: AnalyserNode | null = null;
  private remoteLevelRaf = 0;
  private _serverSampleRate = 24_000; // updated from first audio frame

  // Interrupted-text tracking
  private _ttsWords: string[] = [];
  private _botIsSpeaking = false;
  private static TTS_WORD_BUFFER = 10;

  constructor(callbacks: VoiceCallbacks) {
    this.callbacks = callbacks;
  }

  async connect(wsUrl: string): Promise<void> {
    // 1. Open WebSocket
    this.ws = new WebSocket(wsUrl);
    this.ws.binaryType = "arraybuffer";

    this.ws.onopen = () => {
      console.log("[WS] connected");
      this.callbacks.onConnected?.();
      // Send RTVI client-ready after a short delay to ensure server is listening
      setTimeout(() => this.sendClientReady(), 300);
    };

    this.ws.onclose = (ev) => {
      console.log("[WS] closed: code=%d reason=%s wasClean=%s", ev.code, ev.reason, ev.wasClean);
      console.log("[WS] stats at close: audioFrames=%d textFrames=%d binaryFrames=%d", audioFrameCount, textFrameCount, binaryFrameCount);
      this.cleanup();
      this.callbacks.onDisconnected?.();
    };

    this.ws.onerror = (ev) => {
      console.error("[WS] error event:", ev);
      this.callbacks.onError?.("WebSocket connection error");
    };

    let audioFrameCount = 0;
    let textFrameCount = 0;
    let binaryFrameCount = 0;
    let lastAudioLog = 0;

    this.ws.onmessage = async (ev) => {
      try {
        // Pipecat sends RTVI messages as raw JSON text frames and
        // audio as protobuf binary frames.
        if (typeof ev.data === "string") {
          textFrameCount++;
          console.log("[WS] text frame #%d (%d chars): %s", textFrameCount, ev.data.length, ev.data.slice(0, 200));
          try {
            const msg = JSON.parse(ev.data) as RTVIMessage;
            console.log("[WS] parsed RTVI text message:", msg.type, JSON.stringify(msg.data ?? {}).slice(0, 100));
            this.dispatchRTVIMessage(msg);
          } catch { /* ignore non-JSON text */ }
          return;
        }
        binaryFrameCount++;
        const rawSize = ev.data instanceof ArrayBuffer ? ev.data.byteLength : (ev.data as Blob).size;
        // Log ALL small binary frames (likely RTVI messages, not audio)
        if (rawSize < 500) {
          const peek = ev.data instanceof ArrayBuffer
            ? Array.from(new Uint8Array(ev.data).slice(0, 20)).map(b => b.toString(16).padStart(2, "0")).join(" ")
            : `(blob ${rawSize}b)`;
          console.log("[WS] small binary #%d (%d bytes) peek: %s", binaryFrameCount, rawSize, peek);
        }
        const frame = await deserializeFrame(ev.data);
        if (!frame) {
          console.warn("[WS] binary frame #%d: could not deserialize (%d bytes)", binaryFrameCount, rawSize);
          return;
        }
        if (frame.type === "audio") {
          audioFrameCount++;
          const now = Date.now();
          // Log every 50th audio frame or every 2 seconds
          if (audioFrameCount <= 3 || audioFrameCount % 50 === 0 || now - lastAudioLog > 2000) {
            console.log("[WS] audio frame #%d: %d samples @ %dHz, playCtx=%s, worklet=%s",
              audioFrameCount, frame.audio.length, frame.sampleRate,
              this.playCtx?.state ?? "null", this.playWorklet ? "yes" : "no");
            lastAudioLog = now;
          }
          this.handleAudioFrame(frame.audio, frame.sampleRate);
        } else if (frame.type === "message") {
          console.log("[WS] >>> RTVI MESSAGE:", frame.message.type, JSON.stringify(frame.message.data ?? {}).slice(0, 200));
          this.dispatchRTVIMessage(frame.message);
        }
      } catch (err) {
        console.error("[WS] frame deserialize error:", err);
      }
    };

    // 2. Start playback context FIRST so early audio frames are not dropped
    await this.startPlayback();

    // 3. Start mic capture
    await this.startMic();
  }

  async disconnect(): Promise<void> {
    this.cleanup();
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

  // ── Mic capture ─────────────────────────────────────────────────

  private async startMic(): Promise<void> {
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      // Create AudioContext at the target sample rate; the browser
      // resamples the mic input to 16kHz automatically.
      this.micCtx = new AudioContext({ sampleRate: MIC_SAMPLE_RATE });
      await this.micCtx.audioWorklet.addModule(workletUrl(MIC_PROCESSOR_SRC));

      this.micSource = this.micCtx.createMediaStreamSource(this.micStream);
      this.micWorklet = new AudioWorkletNode(this.micCtx, "mic-processor");

      // Receive PCM16 chunks from the worklet and send over WS
      this.micWorklet.port.onmessage = (ev) => {
        if (ev.data.pcm16 && this.ws?.readyState === WebSocket.OPEN) {
          const encoded = serializeAudio(ev.data.pcm16, MIC_SAMPLE_RATE);
          this.ws.send(encoded);
        }
      };

      this.micSource.connect(this.micWorklet);
      this.micWorklet.connect(this.micCtx.destination); // needed for worklet to process

      // Local audio level metering
      this.micAnalyser = this.micCtx.createAnalyser();
      this.micAnalyser.fftSize = 256;
      this.micSource.connect(this.micAnalyser);
      this.startLocalLevelMetering();
    } catch (err) {
      console.error("[WS] mic setup failed:", err);
      this.callbacks.onError?.("Microphone access failed");
    }
  }

  // ── Audio playback ──────────────────────────────────────────────

  private async startPlayback(): Promise<void> {
    try {
      // Start at 24kHz (ElevenLabs default); will be updated on first frame
      this.playCtx = new AudioContext({ sampleRate: this._serverSampleRate });
      console.log("[WS] playback AudioContext created: state=%s sampleRate=%d", this.playCtx.state, this.playCtx.sampleRate);
      // Ensure the context is running (browsers may suspend until user gesture)
      if (this.playCtx.state === "suspended") {
        console.log("[WS] resuming suspended playback AudioContext");
        await this.playCtx.resume();
      }
      console.log("[WS] playback AudioContext state after resume: %s", this.playCtx.state);

      // Monitor state changes
      this.playCtx.onstatechange = () => {
        console.log("[WS] playback AudioContext state changed to: %s", this.playCtx?.state);
      };

      await this.playCtx.audioWorklet.addModule(workletUrl(PLAY_PROCESSOR_SRC));
      console.log("[WS] playback worklet module loaded");

      this.playWorklet = new AudioWorkletNode(this.playCtx, "play-processor");
      console.log("[WS] playback worklet node created");

      // Remote audio level metering via AnalyserNode
      this.playAnalyser = this.playCtx.createAnalyser();
      this.playAnalyser.fftSize = 256;
      this.playWorklet.connect(this.playAnalyser);
      this.playAnalyser.connect(this.playCtx.destination);

      this.startRemoteLevelMetering();
      console.log("[WS] playback pipeline ready");
    } catch (err) {
      console.error("[WS] playback setup failed:", err);
    }
  }

  private handleAudioFrame(audio: Int16Array, sampleRate: number): void {
    // If the server sample rate changed, recreate the playback context
    if (sampleRate && sampleRate !== this._serverSampleRate && this.playCtx) {
      this._serverSampleRate = sampleRate;
      // For simplicity, just log -- in practice sample rate doesn't change mid-call
      console.log("[WS] server sample rate:", sampleRate);
    }

    if (!this.playWorklet) {
      console.warn("[WS] audio frame received but playWorklet is null!");
      return;
    }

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
    console.log("[WS] client-ready sent");
  }

  private sendRTVIMessage(msg: RTVIMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const encoded = serializeMessage(msg);
    this.ws.send(encoded);
  }

  private async sendInterruptedText(text: string): Promise<void> {
    const msg: RTVIMessage = {
      label: "rtvi-ai",
      type: "client-message",
      id: crypto.randomUUID(),
      data: { t: "interrupted-text", d: { text } },
    };
    this.sendRTVIMessage(msg);
    console.log("[WS] interrupted-text sent:", text);
  }

  private dispatchRTVIMessage(msg: RTVIMessage): void {
    console.log("[WS] dispatchRTVIMessage:", msg.type, msg.data ? JSON.stringify(msg.data).slice(0, 150) : "(no data)");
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
      case "user-transcription":
      case "user-llm-text": {
        const text = (msg.data?.text as string) ?? "";
        if (text) {
          this.callbacks.onUserTranscript?.({ text });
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
        this.playWorklet?.port.postMessage({ event: "interrupt" });
        this.callbacks.onUserStartedSpeaking?.();
        break;
      case "user-stopped-speaking":
        this.callbacks.onUserStoppedSpeaking?.();
        break;
      case "bot-started-speaking":
        this._botIsSpeaking = true;
        this._ttsWords = [];
        this.callbacks.onBotStartedSpeaking?.();
        break;
      case "bot-stopped-speaking":
        this._botIsSpeaking = false;
        this.callbacks.onBotStoppedSpeaking?.();
        break;
      case "error":
      case "bot-error": {
        const errorMsg =
          (msg.data?.message as string) ||
          (msg.data?.error as string) ||
          (msg.data?.text as string) ||
          "Voice pipeline error";
        console.error("[WS] pipeline error:", errorMsg);
        this.callbacks.onError?.(errorMsg);
        break;
      }
      default:
        break;
    }
  }

  // ── Cleanup ─────────────────────────────────────────────────────

  private cleanup(): void {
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
      this.micStream.getTracks().forEach((t) => t.stop());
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
