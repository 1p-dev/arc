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
/** Hold 3 × 64 ms (192 ms) frames behind the gate so soft speech onsets survive without leaking room noise on silence. */
export const MIC_GATE_PRE_ROLL_BATCHES = 3;
/** Bounded pre-open chunk cap while waiting for `voice.dictation.start` to resolve chunked mode (drops oldest). */
export const MAX_PRE_OPEN_CHUNKS = 3;
const CHUNKED_VAD_POLL_MS = 40;
const CHUNKED_VAD_MIN_VOICED_FRAMES = 4;
const CHUNKED_VAD_MIN_FINAL_VOICED_FRAMES = 2;
const CHUNKED_VAD_MIN_THRESHOLD = 0.012;
const CHUNKED_VAD_NOISE_FACTOR = 2.0;
const CHUNKED_VAD_NOISE_MARGIN = 0.003;
const CHUNKED_VAD_MIN_NOISE_FLOOR = 0.0008;
const CHUNKED_VAD_MAX_NOISE_FLOOR = 0.045;

export interface ChunkedDictationVad {
  /** Feed one RMS sample (0..1) and return whether it cleared the adaptive speech threshold. */
  observe(rms: number): boolean;
  /** Consume the current chunk's voiced-frame count and decide whether the chunk should be uploaded. */
  consumeChunk(isFinal: boolean): boolean;
  /** Current adaptive noise floor (exposed for testing). */
  readonly noiseFloor: number;
  /** Voiced frames seen in the current chunk (exposed for testing). */
  readonly voicedFrames: number;
}

/**
 * Adaptive noise-floor VAD for chunked dictation.
 * - Raises the threshold in noisy rooms so ambient noise never counts as speech.
 * - Drops silent/noise-only final chunks on Stop / Auto-send instead of uploading them to Whisper.
 * - Keeps quiet speech in a quiet room (threshold floors at 0.012 RMS).
 */
export function createChunkedDictationVad(): ChunkedDictationVad {
  let noiseFloor = 0.004;
  let initialized = false;
  let voicedFrames = 0;

  return {
    get noiseFloor() {
      return noiseFloor;
    },
    get voicedFrames() {
      return voicedFrames;
    },
    observe(rms: number): boolean {
      const level = Number.isFinite(rms) && rms > 0 ? rms : 0;
      if (!initialized) {
        noiseFloor =
          level <= CHUNKED_VAD_MAX_NOISE_FLOOR
            ? Math.max(CHUNKED_VAD_MIN_NOISE_FLOOR, level)
            : 0.004;
        initialized = true;
      } else if (level < noiseFloor) {
        noiseFloor = noiseFloor * 0.8 + level * 0.2;
      } else {
        // Track steady ambient noise slowly upward without chasing speech bursts.
        const cap = Math.min(level, CHUNKED_VAD_MAX_NOISE_FLOOR);
        const currentThreshold = Math.max(
          CHUNKED_VAD_MIN_THRESHOLD,
          noiseFloor * CHUNKED_VAD_NOISE_FACTOR + CHUNKED_VAD_NOISE_MARGIN,
        );
        const rate = level < currentThreshold ? 0.08 : 0.005;
        noiseFloor = noiseFloor * (1 - rate) + cap * rate;
      }
      noiseFloor = Math.min(CHUNKED_VAD_MAX_NOISE_FLOOR, Math.max(CHUNKED_VAD_MIN_NOISE_FLOOR, noiseFloor));
      const threshold = Math.max(CHUNKED_VAD_MIN_THRESHOLD, noiseFloor * CHUNKED_VAD_NOISE_FACTOR + CHUNKED_VAD_NOISE_MARGIN);
      if (level >= threshold) {
        voicedFrames += 1;
        return true;
      }
      return false;
    },
    consumeChunk(isFinal: boolean): boolean {
      const count = voicedFrames;
      voicedFrames = 0;
      const minFrames = isFinal ? CHUNKED_VAD_MIN_FINAL_VOICED_FRAMES : CHUNKED_VAD_MIN_VOICED_FRAMES;
      return count >= minFrames;
    },
  };
}

export const DICTATION_MIC_WORKLET_SRC = /* js */ `
class DictationMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.noiseFloor = 0.004;
    this.gateHold = 0;
    this.batch = new Float32Array(1024);
    this.batchLen = 0;
    this.preRoll = [];
  }
  emitPcm16(samples, len, open) {
    const pcm16 = new ArrayBuffer(len * 2);
    const view = new DataView(pcm16);
    for (let i = 0; i < len; i++) {
      const s = open ? Math.max(-1, Math.min(1, samples[i])) : 0;
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    this.port.postMessage({ pcm16 }, [pcm16]);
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
    const wasOpen = this.gateHold > 0;
    if (rms >= openLevel) this.gateHold = ${MIC_GATE_HOLD_SAMPLES};
    const open = this.gateHold > 0;
    this.gateHold = Math.max(0, this.gateHold - this.batchLen);

    if (open) {
      if (!wasOpen && this.preRoll.length > 0) {
        for (let i = 0; i < this.preRoll.length; i++) {
          const held = this.preRoll[i];
          this.emitPcm16(held, held.length, true);
        }
        this.preRoll.length = 0;
      }
      this.emitPcm16(this.batch, this.batchLen, true);
    } else {
      // Hold recent quiet frames so a soft speech onset flushes unmuted when the gate opens,
      // while steady silence ages out strictly as zero PCM16 (never leaking room noise).
      this.preRoll.push(this.batch.slice(0, this.batchLen));
      if (this.preRoll.length > ${MIC_GATE_PRE_ROLL_BATCHES}) {
        const aged = this.preRoll.shift();
        this.emitPcm16(aged, aged.length, false);
      }
    }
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
  /**
   * Commit a click-time `"auto"` capture to `"live"` or `"chunked"` once `voice.dictation.start`
   * resolves, tearing down the unused branch and flushing any pre-open chunked blobs in order.
   */
  selectMode?: (mode: "live" | "chunked", opts?: { chunkMs?: number }) => void;
  /** Flush any trailing chunk (chunked mode, unless `discard: true`) and tear down tracks, worklet, and AudioContext. */
  stop(opts?: { discard?: boolean }): Promise<void>;
}

export async function startDictationMic(options: {
  mode: "live" | "chunked" | "auto";
  deviceId?: string;
  chunkMs?: number;
  onPcm16?: (pcm16Base64: string) => void;
  onChunk?: (audioBase64: string, mimeType: string) => void;
}): Promise<DictationMicHandle> {
  let preferredDeviceId = options.deviceId?.trim() ?? "";
  let stream = await acquireAudioInput({
    preferredId: preferredDeviceId,
    binding: Boolean(preferredDeviceId),
    base: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let activeInputId = activeInputIdOf(stream);
  let closed = false;
  let swapping = false;
  let activeMode: "live" | "chunked" | "auto" = options.mode;

  const audioCtx = new AudioContext(
    options.mode === "live" || options.mode === "auto" ? { sampleRate: MIC_SAMPLE_RATE } : undefined,
  );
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
  let vadTimer: ReturnType<typeof setInterval> | undefined;
  const chunkedVad =
    options.mode === "chunked" || options.mode === "auto" ? createChunkedDictationVad() : null;
  let chunkMs = Math.max(1500, options.chunkMs ?? 3500);
  let stopRequested = false;
  let discardChunked = false;
  let resolveFinalChunk: (() => void) | null = null;
  const preOpenChunks: Array<{ audioBase64: string; mimeType: string }> = [];

  const observeChunkedVadNow = () => {
    if (!chunkedVad || closed || discardChunked) return;
    analyser.getByteTimeDomainData(timeBuf);
    chunkedVad.observe(rmsAmplitude(timeBuf));
  };

  const mimeType =
    typeof MediaRecorder === "undefined"
      ? "audio/webm"
      : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((c) => MediaRecorder.isTypeSupported(c)) ??
        "audio/webm";

  const teardownWorklet = () => {
    try {
      worklet?.port.close();
      worklet?.disconnect();
    } catch {
      // Ignore teardown errors.
    }
    worklet = null;
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = null;
    }
  };

  const teardownChunkedDiscard = () => {
    discardChunked = true;
    preOpenChunks.length = 0;
    if (cycleTimer) {
      clearTimeout(cycleTimer);
      cycleTimer = undefined;
    }
    if (vadTimer) {
      clearInterval(vadTimer);
      vadTimer = undefined;
    }
    if (recorder && recorder.state === "recording") {
      try {
        recorder.stop();
      } catch {
        // Ignore stop race.
      }
    }
    recorder = null;
    if (destination) {
      try {
        source.disconnect(destination);
      } catch {
        // Ignore disconnect errors.
      }
      destination = null;
    }
  };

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
        base: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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

  const startChunkedCapture = () => {
    if (typeof MediaRecorder === "undefined") return;
    destination = audioCtx.createMediaStreamDestination();
    source.connect(destination);
    vadTimer = setInterval(observeChunkedVadNow, CHUNKED_VAD_POLL_MS);

    const startChunkRecorder = () => {
      if (closed || stopRequested || discardChunked || !destination) return;
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(destination.stream, mimeType ? { mimeType } : undefined);
      recorder = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      rec.onstop = () => {
        if (discardChunked) {
          if (stopRequested) resolveFinalChunk?.();
          return;
        }
        const blob = new Blob(chunks, { type: mimeType });
        const isFinal = stopRequested;
        const hasSpeech = chunkedVad ? chunkedVad.consumeChunk(isFinal) : true;
        if (blob.size > 0 && hasSpeech) {
          void blob
            .arrayBuffer()
            .then((buf) => {
              if (discardChunked) return;
              const audioBase64 = arrayBufferToBase64(buf);
              if (activeMode === "auto") {
                if (closed) return;
                preOpenChunks.push({ audioBase64, mimeType });
                while (preOpenChunks.length > MAX_PRE_OPEN_CHUNKS) {
                  preOpenChunks.shift();
                }
                return;
              }
              if (!closed || isFinal) options.onChunk?.(audioBase64, mimeType);
            })
            .finally(() => {
              if (isFinal) resolveFinalChunk?.();
            });
        } else if (isFinal) {
          resolveFinalChunk?.();
        }
        if (!isFinal && !closed && !discardChunked) {
          startChunkRecorder();
        }
      };
      rec.onstart = () => {
        if (cycleTimer) clearTimeout(cycleTimer);
        cycleTimer = setTimeout(() => {
          if (rec.state === "recording" && !stopRequested && !discardChunked) {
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
  };

  if (options.mode === "chunked" || options.mode === "auto") {
    startChunkedCapture();
  }

  if (options.mode === "live" || options.mode === "auto") {
    const hasWorklet = Boolean(audioCtx.audioWorklet && typeof AudioWorkletNode !== "undefined");
    if (options.mode === "live" || hasWorklet) {
      workletBlobUrl = URL.createObjectURL(new Blob([DICTATION_MIC_WORKLET_SRC], { type: "application/javascript" }));
      await audioCtx.audioWorklet.addModule(workletBlobUrl);
      if (closed) {
        teardownWorklet();
      } else {
        worklet = new AudioWorkletNode(audioCtx, "dictation-mic-processor");
        worklet.port.onmessage = (ev: MessageEvent<{ pcm16?: ArrayBuffer }>) => {
          if (closed || !ev.data?.pcm16 || activeMode === "chunked") return;
          options.onPcm16?.(arrayBufferToBase64(ev.data.pcm16));
        };
        source.connect(worklet);
        worklet.connect(audioCtx.destination);
      }
    }
  }

  return {
    sampleLevels(bars: Float32Array): number {
      if (closed) {
        bars.fill(0);
        return 0;
      }
      analyser.getByteTimeDomainData(timeBuf);
      const rms = rmsAmplitude(timeBuf);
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

    selectMode(resolvedMode: "live" | "chunked", opts?: { chunkMs?: number }) {
      if (closed || activeMode !== "auto") return;
      activeMode = resolvedMode;
      if (resolvedMode === "live") {
        teardownChunkedDiscard();
        return;
      }
      teardownWorklet();
      if (opts?.chunkMs !== undefined) {
        chunkMs = Math.max(1500, opts.chunkMs);
      }
      const pending = preOpenChunks.splice(0, preOpenChunks.length);
      for (const item of pending) {
        if (!closed) options.onChunk?.(item.audioBase64, item.mimeType);
      }
    },

    async stop(stopOpts?: { discard?: boolean }): Promise<void> {
      if (closed) return;
      const discard = stopOpts?.discard === true || activeMode === "auto";
      if (discard) {
        closed = true;
        stopRequested = true;
        teardownChunkedDiscard();
        teardownWorklet();
        stopDeviceWatch();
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
        return;
      }

      observeChunkedVadNow();
      stopRequested = true;
      if (cycleTimer) {
        clearTimeout(cycleTimer);
        cycleTimer = undefined;
      }
      if (vadTimer) {
        clearInterval(vadTimer);
        vadTimer = undefined;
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
      teardownWorklet();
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
