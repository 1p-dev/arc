/**
 * Microphone capture for live composer dictation.
 *
 * Reuses the house microphone-acquisition and hot-swap machinery
 * (`audio-input-devices.ts`), the 16 kHz PCM16 AudioWorklet pattern with
 * adaptive noise gate and 64 ms batching (matching `wsClient.ts`), and
 * `rmsAmplitude` (`audio-level-history.ts`) for live VU bars and Auto-send
 * gap detection. Supports both `live` (PCM16 worklet) and `chunked`
 * (MediaRecorder + RMS VAD gate) modes without persisting any audio.
 */

import {
  acquireAudioInput,
  activeInputIdOf,
  listAudioInputDevices,
  resolveEffectiveInputId,
  watchAudioInputDevices,
} from "@/lib/audio-input-devices";
import { rmsAmplitude } from "@/lib/audio-level-history";

const MIC_SAMPLE_RATE = 16_000;
const MIC_GATE_OPEN_FACTOR = 2.5;
const MIC_GATE_OPEN_MARGIN = 0.0025;
const MIC_GATE_HOLD_SAMPLES = Math.round(MIC_SAMPLE_RATE * 0.8);
const VAD_MIN_VOICED_FRAMES = 6;
const CHUNKED_VAD_THRESHOLD = 0.025;

const DICTATION_MIC_WORKLET_SRC = /* js */ `
class DictationMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.noiseFloor = 0.004;
    this.gateHold = 0;
    this.batch = new Float32Array(1024);
    this.batchLen = 0;
  }
  flushBatch() {
    let sumSq = 0;
    for (let i = 0; i < this.batchLen; i++) sumSq += this.batch[i] * this.batch[i];
    const rms = this.batchLen ? Math.sqrt(sumSq / this.batchLen) : 0;
    if (rms < this.noiseFloor) this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;
    else this.noiseFloor = this.noiseFloor * 1.0004;
    if (this.noiseFloor < 0.0008) this.noiseFloor = 0.0008;
    if (this.noiseFloor > 0.02) this.noiseFloor = 0.02;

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
registerProcessor("dictation-mic-processor", DictationMicProcessor);
`;

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export interface DictationMicHandle {
  /** Sample current RMS (0..1) and fill `bars` with symmetric energy bars for the VU pill. */
  sampleLevels(bars: Float32Array): number;
  /** Hot-swap the active microphone without interrupting dictation. */
  setInputDevice(deviceId: string): void;
  /** Flush any trailing chunk (chunked mode) and tear down tracks, worklet, and AudioContext. */
  stop(): Promise<void>;
}

export async function startDictationMic(options: {
  mode: "live" | "chunked";
  deviceId?: string;
  chunkMs?: number;
  onPcm16?: (pcm16Base64: string) => void;
  onChunk?: (audioBase64: string, mimeType: string) => void;
}): Promise<DictationMicHandle> {
  let preferredDeviceId = options.deviceId?.trim() ?? "";
  let stream = await acquireAudioInput({
    preferredId: preferredDeviceId,
    binding: Boolean(preferredDeviceId),
    base: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
  });
  let activeInputId = activeInputIdOf(stream);
  let closed = false;
  let swapping = false;

  const audioCtx = new AudioContext(options.mode === "live" ? { sampleRate: MIC_SAMPLE_RATE } : undefined);
  if (audioCtx.state === "suspended") {
    try {
      await audioCtx.resume();
    } catch {
      // Some browsers resume automatically once capture starts.
    }
  }

  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  const timeBuf = new Uint8Array(analyser.frequencyBinCount);
  const freqBuf = new Uint8Array(analyser.frequencyBinCount);

  let source: MediaStreamAudioSourceNode = audioCtx.createMediaStreamSource(stream);
  source.connect(analyser);

  let worklet: AudioWorkletNode | null = null;
  let workletBlobUrl: string | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let recorder: MediaRecorder | null = null;
  let cycleTimer: ReturnType<typeof setTimeout> | undefined;
  let chunkVoicedFrames = 0;
  let stopRequested = false;
  let resolveFinalChunk: (() => void) | null = null;

  const mimeType =
    typeof MediaRecorder === "undefined"
      ? "audio/webm"
      : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((c) => MediaRecorder.isTypeSupported(c)) ??
        "audio/webm";

  const attachSource = (nextStream: MediaStream) => {
    try {
      source.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    source = audioCtx.createMediaStreamSource(nextStream);
    source.connect(analyser);
    if (worklet) source.connect(worklet);
    if (destination) source.connect(destination);
  };

  const swapDevice = async (reason: "device-list" | "track-ended" | "explicit") => {
    if (closed || swapping) return;
    if (reason === "device-list") {
      const target = resolveEffectiveInputId(await listAudioInputDevices(), preferredDeviceId);
      if (!target || target === activeInputId) return;
    }
    swapping = true;
    try {
      const next = await acquireAudioInput({
        preferredId: preferredDeviceId,
        binding: reason === "explicit",
        base: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      if (closed) {
        next.getTracks().forEach((t) => t.stop());
        return;
      }
      const prev = stream;
      stream = next;
      activeInputId = activeInputIdOf(next);
      attachSource(next);
      next.getAudioTracks().forEach((track) => {
        track.onended = () => {
          void swapDevice("track-ended");
        };
      });
      prev.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    } catch {
      // Stay on the working mic rather than dropping dictation.
    } finally {
      swapping = false;
    }
  };

  stream.getAudioTracks().forEach((track) => {
    track.onended = () => {
      void swapDevice("track-ended");
    };
  });
  const stopDeviceWatch = watchAudioInputDevices(() => {
    void swapDevice("device-list");
  });

  if (options.mode === "live") {
    workletBlobUrl = URL.createObjectURL(new Blob([DICTATION_MIC_WORKLET_SRC], { type: "application/javascript" }));
    await audioCtx.audioWorklet.addModule(workletBlobUrl);
    worklet = new AudioWorkletNode(audioCtx, "dictation-mic-processor");
    worklet.port.onmessage = (ev: MessageEvent<{ pcm16?: ArrayBuffer }>) => {
      if (closed || !ev.data?.pcm16) return;
      options.onPcm16?.(arrayBufferToBase64(ev.data.pcm16));
    };
    source.connect(worklet);
    worklet.connect(audioCtx.destination);
  } else {
    destination = audioCtx.createMediaStreamDestination();
    source.connect(destination);
    const chunkMs = Math.max(1500, options.chunkMs ?? 3500);

    const startChunkRecorder = () => {
      if (closed || stopRequested || !destination) return;
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(destination.stream, mimeType ? { mimeType } : undefined);
      recorder = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      rec.onstop = () => {
        const blob = new Blob(chunks, { type: mimeType });
        const voiced = chunkVoicedFrames;
        chunkVoicedFrames = 0;
        const isFinal = stopRequested;
        if (blob.size > 0 && (isFinal || voiced >= VAD_MIN_VOICED_FRAMES)) {
          void blob
            .arrayBuffer()
            .then((buf) => {
              if (!closed || isFinal) options.onChunk?.(arrayBufferToBase64(buf), mimeType);
            })
            .finally(() => {
              if (isFinal) resolveFinalChunk?.();
            });
        } else if (isFinal) {
          resolveFinalChunk?.();
        }
        if (!isFinal && !closed) {
          startChunkRecorder();
        }
      };
      rec.onstart = () => {
        if (cycleTimer) clearTimeout(cycleTimer);
        cycleTimer = setTimeout(() => {
          if (rec.state === "recording" && !stopRequested) {
            try {
              rec.stop();
            } catch {
              // Ignore stop race.
            }
          }
        }, chunkMs);
      };
      rec.start(1000);
    };
    startChunkRecorder();
  }

  return {
    sampleLevels(bars: Float32Array): number {
      if (closed) {
        bars.fill(0);
        return 0;
      }
      analyser.getByteTimeDomainData(timeBuf);
      const rms = rmsAmplitude(timeBuf);
      if (options.mode === "chunked" && rms >= CHUNKED_VAD_THRESHOLD) {
        chunkVoicedFrames++;
      }
      analyser.getByteFrequencyData(freqBuf);
      const count = bars.length;
      const usableBins = Math.min(freqBuf.length, 48);
      for (let i = 0; i < count; i++) {
        // Symmetric centre-weighted spectrum mapping for a clean Apple-style VU shape.
        const distFromCenter = Math.abs(i - (count - 1) / 2) / Math.max(1, (count - 1) / 2);
        const bin = Math.min(usableBins - 1, Math.floor((1 - distFromCenter * 0.7) * (usableBins * 0.65)) + (i % 4));
        const raw = (freqBuf[bin] ?? 0) / 255;
        const shaped = Math.min(1, Math.sqrt(Math.max(0, raw * 1.15 - 0.04)) * (1 - distFromCenter * 0.25));
        bars[i] = Math.max(0.14, shaped);
      }
      return rms;
    },

    setInputDevice(deviceId: string) {
      preferredDeviceId = deviceId.trim();
      void swapDevice("explicit");
    },

    async stop(): Promise<void> {
      if (closed) return;
      stopRequested = true;
      if (cycleTimer) {
        clearTimeout(cycleTimer);
        cycleTimer = undefined;
      }
      if (recorder && recorder.state === "recording") {
        await new Promise<void>((resolve) => {
          const fallbackTimer = setTimeout(resolve, 600);
          resolveFinalChunk = () => {
            clearTimeout(fallbackTimer);
            resolve();
          };
          try {
            recorder?.stop();
          } catch {
            clearTimeout(fallbackTimer);
            resolve();
          }
        });
      }
      closed = true;
      stopDeviceWatch();
      try {
        worklet?.port.close();
        worklet?.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      if (workletBlobUrl) {
        URL.revokeObjectURL(workletBlobUrl);
        workletBlobUrl = null;
      }
      try {
        source.disconnect();
      } catch {
        // Ignore.
      }
      stream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      await audioCtx.close().catch(() => {});
    },
  };
}
