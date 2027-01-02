import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import { createVoiceDictationHandlers } from "../../gateway/server-methods/voice-dictation.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import {
  AUDIO_SILENCE_SAMPLE_RATE,
  encodePcm16Wav,
  tryDecodePcm16WavBuffer,
} from "../../media-understanding/audio-silence.js";
import {
  activeDictationSessionCount,
  cancelDictationSession,
  closeDictationSessionsForConn,
  pushDictationAudio,
  startDictationSession,
  stopDictationSession,
  type DictationManagerDeps,
} from "./sessions.js";
import type { DictationEventPayload } from "./types.js";

const BYTES_PER_MS = (AUDIO_SILENCE_SAMPLE_RATE * 2) / 1_000;
const LOST_WORDS_MSG = "Some of your last words couldn't be turned into text.";
const CHUNK_ROUTING: NonNullable<DictationManagerDeps["routing"]> = {
  connectedProviders: () => [],
  resolveListeningCandidates: () => [],
  resolveTranscriptionChain: () => [{ provider: "player-one-voice", model: "whisper-large-v3-turbo" }],
};

function silencePcm(ms: number): Buffer {
  return Buffer.alloc(Math.round(ms * BYTES_PER_MS));
}

function tonePcm(ms: number, freqHz = 440, amplitude = 0.16): Buffer {
  const samples = Math.round((ms / 1_000) * AUDIO_SILENCE_SAMPLE_RATE);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / AUDIO_SILENCE_SAMPLE_RATE) * amplitude;
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32_767), i * 2);
  }
  return buf;
}

function loadRealLibriSpeechPcm(): Buffer {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const wavPath = path.resolve(here, "../../media-understanding/test-fixtures/librispeech-6930-76324-0013.wav");
  const parsed = tryDecodePcm16WavBuffer(fs.readFileSync(wavPath));
  if (!parsed || parsed.sampleRate !== AUDIO_SILENCE_SAMPLE_RATE) {
    throw new Error("Expected 16 kHz PCM16 WAV fixture librispeech-6930-76324-0013.wav");
  }
  return parsed.pcm16;
}

async function decodeWavFile(filePath: string): Promise<Buffer> {
  const parsed = tryDecodePcm16WavBuffer(await fsp.readFile(filePath));
  if (!parsed || parsed.sampleRate !== AUDIO_SILENCE_SAMPLE_RATE) {
    throw new Error(`Not a 16 kHz PCM16 WAV: ${filePath}`);
  }
  return parsed.pcm16;
}

/** Encode a distinctive tone frequency per word tag so a fake STT can decode which audio regions arrived. */
function detectFrequencies(pcm: Buffer): number[] {
  const found: number[] = [];
  const win = 1_600; // 100 ms (exact integer cycles for multiples of 10 Hz)
  for (let off = 0; off + win * 2 <= pcm.byteLength; off += win * 2) {
    let crossings = 0;
    let sumSq = 0;
    let prev = pcm.readInt16LE(off);
    for (let i = 1; i < win; i += 1) {
      const cur = pcm.readInt16LE(off + i * 2);
      const norm = cur / 32_768;
      sumSq += norm * norm;
      if ((prev <= 0 && cur > 0) || (prev >= 0 && cur < 0)) {
        crossings += 1;
      }
      prev = cur;
    }
    if (Math.sqrt(sumSq / win) < 0.04) {
      continue;
    }
    const estHz = Math.round(((crossings / 2) * AUDIO_SILENCE_SAMPLE_RATE) / win / 300) * 300;
    if (estHz >= 300 && found.at(-1) !== estHz) {
      found.push(estHz);
    }
  }
  return found;
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("chunked dictation pause-settling", () => {
  const conns = new Set<string>();
  const logRecords: string[] = [];
  let logDir = "";
  let unregisterLog: (() => void) | undefined;

  beforeAll(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-settle-log-"));
    setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
    unregisterLog = registerLogTransport((record) => {
      logRecords.push(JSON.stringify(record));
    });
  });

  afterAll(() => {
    unregisterLog?.();
    resetLogger();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    logRecords.length = 0;
  });

  afterEach(() => {
    for (const connId of conns) {
      closeDictationSessionsForConn(connId);
    }
    conns.clear();
  });

  async function startChunked(
    connId: string,
    opts?: {
      language?: string;
      prompt?: string;
      turnContext?: { outside: boolean; unattended: boolean };
      idleTimeoutMs?: number;
      onEvent?: (e: DictationEventPayload) => void;
    },
  ) {
    conns.add(connId);
    const events: DictationEventPayload[] = [];
    const started = await startDictationSession(
      {
        connId,
        cfg: {},
        ...(opts?.prompt ? { context: { prompt: opts.prompt } } : {}),
        ...(opts?.turnContext ? { turnContext: opts.turnContext } : {}),
        emit: (e) => {
          events.push(e);
          opts?.onEvent?.(e);
        },
      },
      {
        resolveLanguage: () => opts?.language ?? "en",
        routing: CHUNK_ROUTING,
        ...(opts?.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      },
    );
    expect(started.mode).toBe("chunked");
    return { started, events };
  }

  function pushWav(
    connId: string,
    dictationId: string,
    pcm: Buffer,
    transcribeFile: unknown,
    extra?: Partial<DictationManagerDeps>,
  ) {
    return pushDictationAudio(
      { connId, dictationId, audio: encodePcm16Wav(pcm), mimeType: "audio/wav" },
      { transcribeFile: transcribeFile as never, decodePcm16: decodeWavFile, ...extra },
    );
  }

  it("splits A, 1 s pause, A, 1 s pause, B into two finals and one interim without losing either copy of A", async () => {
    const speechA = loadRealLibriSpeechPcm(); // 4.04 s real speech (> 2.5 s)
    const speechB = speechA.subarray(0, Math.round(2_000 * BYTES_PER_MS));
    const joined = Buffer.concat([speechA, silencePcm(1_000), speechA, silencePcm(1_000), speechB]);

    const seenLengthsMs: number[] = [];
    let callIdx = 0;
    const labels = ["It can't hurt anything.", "It can't hurt anything.", "Next sentence."];
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      seenLengthsMs.push(Math.round(pcm.byteLength / BYTES_PER_MS));
      return { text: labels[callIdx++] ?? "extra", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started, events } = await startChunked("conn-settle-repeat-a");
    await pushWav("conn-settle-repeat-a", started.dictationId, joined, transcribeFile);

    expect(transcribeFile).toHaveBeenCalledTimes(3);
    expect(seenLengthsMs.every((ms) => ms <= 20_000)).toBe(true);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "final", text: "It can't hurt anything." },
      { dictationId: started.dictationId, kind: "final", text: "It can't hurt anything." },
      { dictationId: started.dictationId, kind: "interim", text: "Next sentence." },
    ]);
  });

  it("keeps a short (< 1 s) voiced rest after a pause in the draft so it is present at stop", async () => {
    const speechA = loadRealLibriSpeechPcm();
    const shortTail = tonePcm(400, 600);
    const full = Buffer.concat([speechA, silencePcm(800), shortTail]);
    const cutByte = Math.round(3_500 * BYTES_PER_MS);
    const piece1 = full.subarray(0, cutByte);
    const piece2 = full.subarray(cutByte);

    const seenByteLengths: number[] = [];
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      seenByteLengths.push(pcm.byteLength);
      return {
        text: pcm.byteLength > cutByte ? "full sentence and short tail" : "partial sentence",
        provider: "player-one-voice",
        model: "whisper-large-v3-turbo",
      };
    });

    const { started, events } = await startChunked("conn-settle-short-rest");
    await pushWav("conn-settle-short-rest", started.dictationId, piece1, transcribeFile);
    await pushWav("conn-settle-short-rest", started.dictationId, piece2, transcribeFile);
    await stopDictationSession({ connId: "conn-settle-short-rest", dictationId: started.dictationId });

    expect(seenByteLengths).toEqual([piece1.byteLength, full.byteLength]);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "partial sentence" },
      { dictationId: started.dictationId, kind: "interim", text: "full sentence and short tail" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("keeps a word onset in a silent-classified rest so the next piece receives its start", async () => {
    const seenByteLengths: number[] = [];
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      seenByteLengths.push(pcm.byteLength);
      return {
        text: seenByteLengths.length === 1 ? "first clause" : "second clause",
        provider: "player-one-voice",
        model: "whisper-large-v3-turbo",
      };
    });

    const { started, events } = await startChunked("conn-settle-onset");
    // 3 s speech + 800 ms pause + 40 ms onset (2 voiced frames < 3 -> rest counts as silence and is skipped by STT).
    const onset = tonePcm(40, 900);
    const piece1 = Buffer.concat([tonePcm(3_000, 300), silencePcm(800), onset]);
    const piece2 = tonePcm(2_000, 900);

    await pushWav("conn-settle-onset", started.dictationId, piece1, transcribeFile);
    await pushWav("conn-settle-onset", started.dictationId, piece2, transcribeFile);
    await stopDictationSession({ connId: "conn-settle-onset", dictationId: started.dictationId });

    // Rest (~400 ms trailing half of pause + 40 ms onset) was retained and joined ahead of piece2.
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(seenByteLengths[1]).toBe(Math.round(440 * BYTES_PER_MS) + piece2.byteLength);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "final", text: "first clause" },
      { dictationId: started.dictationId, kind: "interim", text: "second clause" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("retains audio on mid-take failure (even across a silent chunk and a partial-list failure) and delivers every word once in order", async () => {
    const words = new Map<number, string>([
      [300, "one"],
      [600, "two"],
      [900, "three"],
    ]);
    const decodeWords = async (filePath: string) =>
      detectFrequencies(await decodeWavFile(filePath))
        .map((hz) => words.get(hz))
        .filter(Boolean)
        .join(" ");

    // Part A: failure after an existing draft, followed by a silent chunk -> must NOT drop "two".
    let callsA = 0;
    const tfA = vi.fn(async (p: { filePath: string }) => {
      callsA += 1;
      if (callsA === 2) {
        throw new Error("temporary 503");
      }
      return { text: await decodeWords(p.filePath), provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });
    const { started: sA, events: eA } = await startChunked("conn-settle-fail-silent");
    await pushWav("conn-settle-fail-silent", sA.dictationId, tonePcm(2_000, 300), tfA);
    await pushWav("conn-settle-fail-silent", sA.dictationId, tonePcm(2_000, 600), tfA);
    await pushWav("conn-settle-fail-silent", sA.dictationId, silencePcm(2_000), tfA);
    expect(eA).toEqual([
      { dictationId: sA.dictationId, kind: "interim", text: "one" },
      {
        dictationId: sA.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "temporary 503",
        fatal: false,
      },
      { dictationId: sA.dictationId, kind: "final", text: "one two" },
    ]);

    // Part B: pause inside kept sound where part 1 succeeds and part 2 fails -> nothing emitted prematurely, recovery delivers every word once in order.
    let callsB = 0;
    const tfB = vi.fn(async (p: { filePath: string }) => {
      callsB += 1;
      if (callsB === 3) {
        throw new Error("second call in list failed");
      }
      return { text: await decodeWords(p.filePath), provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });
    const { started: sB, events: eB } = await startChunked("conn-settle-fail-partial");
    // Call 1: "one" (3 s) -> interim "one"
    await pushWav("conn-settle-fail-partial", sB.dictationId, tonePcm(3_000, 300), tfB);
    // Calls 2 & 3: pause + "two" (3 s) -> split into [one] (call 2 ok) + [two] (call 3 throws!) -> emit only error, keep all sound.
    await pushWav(
      "conn-settle-fail-partial",
      sB.dictationId,
      Buffer.concat([silencePcm(800), tonePcm(3_000, 600)]),
      tfB,
    );
    // Calls 4, 5, 6: pause + "three" (2 s) -> split into [one], [two], [three] -> all succeed in order.
    await pushWav(
      "conn-settle-fail-partial",
      sB.dictationId,
      Buffer.concat([silencePcm(800), tonePcm(2_000, 900)]),
      tfB,
    );
    expect(eB).toEqual([
      { dictationId: sB.dictationId, kind: "interim", text: "one" },
      {
        dictationId: sB.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "second call in list failed",
        fatal: false,
      },
      { dictationId: sB.dictationId, kind: "final", text: "one" },
      { dictationId: sB.dictationId, kind: "final", text: "two" },
      { dictationId: sB.dictationId, kind: "interim", text: "three" },
    ]);
  });

  it("never sends a part over 20 s when recovering after several failures before 60 s", async () => {
    let attempts = 0;
    const recoveredDurationsMs: number[] = [];
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      attempts += 1;
      if (attempts <= 12) {
        throw new Error("outage");
      }
      const pcm = await decodeWavFile(p.filePath);
      recoveredDurationsMs.push(Math.round(pcm.byteLength / BYTES_PER_MS));
      return {
        text: `part-${recoveredDurationsMs.length}`,
        provider: "player-one-voice",
        model: "whisper-large-v3-turbo",
      };
    });

    const { started, events } = await startChunked("conn-settle-long-outage");
    // 13 x 3.5 s = 45.5 s (< 60 s); first 12 chunks fail, 13th recovers across >= 3 sequential parts <= 20 s.
    for (let i = 0; i < 13; i += 1) {
      await pushWav("conn-settle-long-outage", started.dictationId, tonePcm(3_500, 400), transcribeFile);
    }

    expect(recoveredDurationsMs.length).toBeGreaterThanOrEqual(3);
    expect(recoveredDurationsMs.every((ms) => ms <= 20_000)).toBe(true);
    expect(recoveredDurationsMs.reduce((a, b) => a + b, 0)).toBe(45_500);
    expect(events.filter((e) => e.kind === "final").map((e) => (e.kind === "final" ? e.text : ""))).toEqual(
      recoveredDurationsMs.slice(0, -1).map((_, idx) => `part-${idx + 1}`),
    );
    expect(events.filter((e) => e.kind === "interim").map((e) => (e.kind === "interim" ? e.text : ""))).toEqual([
      `part-${recoveredDurationsMs.length}`,
    ]);
  });

  it("emits one fatal error and closes with no further call when failures exceed 60 s", async () => {
    const transcribeFile = vi.fn(async () => {
      throw new Error("service down");
    });

    const { started, events } = await startChunked("conn-settle-over-60s");
    // 17 x 3.5 s = 59.5 s <= 60 s (non-fatal warnings only, session stays open).
    for (let i = 0; i < 17; i += 1) {
      await pushWav("conn-settle-over-60s", started.dictationId, tonePcm(3_500, 400), transcribeFile);
    }
    expect(activeDictationSessionCount()).toBe(1);
    expect(events.every((e) => e.kind === "error" && !e.fatal)).toBe(true);

    // 18th chunk reaches 63.0 s > 60 s -> one fatal error and closed once.
    await pushWav("conn-settle-over-60s", started.dictationId, tonePcm(3_500, 400), transcribeFile);
    expect(activeDictationSessionCount()).toBe(0);
    const fatalErrors = events.filter((e) => e.kind === "error" && e.fatal);
    expect(fatalErrors).toEqual([
      {
        dictationId: started.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: LOST_WORDS_MSG,
        fatal: true,
      },
    ]);
    expect(events.filter((e) => e.kind === "closed")).toEqual([
      { dictationId: started.dictationId, kind: "closed", reason: "upstream_closed" },
    ]);

    const callsBeforeExtra = transcribeFile.mock.calls.length;
    await expect(
      pushWav("conn-settle-over-60s", started.dictationId, tonePcm(1_000, 400), transcribeFile),
    ).rejects.toThrow(/not found or already closed/i);
    expect(transcribeFile).toHaveBeenCalledTimes(callsBeforeExtra);
  });

  it("emits one fatal error before closed on stop when the last piece failed, and no error when the last piece succeeded without text", async () => {
    // 1) Last piece fails, then stop -> fatal error before closed, earlier draft kept, no extra STT call.
    let callsFail = 0;
    const tfFail = vi.fn(async () => {
      callsFail += 1;
      if (callsFail === 2) {
        throw new Error("timeout");
      }
      return { text: "earlier draft", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });
    const { started: sFail, events: eFail } = await startChunked("conn-settle-last-fail");
    await pushWav("conn-settle-last-fail", sFail.dictationId, tonePcm(2_000, 300), tfFail);
    await pushWav("conn-settle-last-fail", sFail.dictationId, tonePcm(2_000, 600), tfFail);
    await stopDictationSession({ connId: "conn-settle-last-fail", dictationId: sFail.dictationId });

    expect(tfFail).toHaveBeenCalledTimes(2);
    expect(eFail).toEqual([
      { dictationId: sFail.dictationId, kind: "interim", text: "earlier draft" },
      {
        dictationId: sFail.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "timeout",
        fatal: false,
      },
      {
        dictationId: sFail.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: LOST_WORDS_MSG,
        fatal: true,
      },
      { dictationId: sFail.dictationId, kind: "closed", reason: "stopped" },
    ]);

    // 2) Last piece succeeds without text (cough / noise), then stop -> no error.
    const tfEmpty = vi.fn(async () => ({ text: "", provider: "player-one-voice", model: "whisper-large-v3-turbo" }));
    const { started: sEmpty, events: eEmpty } = await startChunked("conn-settle-last-empty");
    await pushWav("conn-settle-last-empty", sEmpty.dictationId, tonePcm(2_000, 300), tfEmpty);
    await stopDictationSession({ connId: "conn-settle-last-empty", dictationId: sEmpty.dictationId });

    expect(tfEmpty).toHaveBeenCalledTimes(1);
    expect(eEmpty).toEqual([{ dictationId: sEmpty.dictationId, kind: "closed", reason: "stopped" }]);
  });

  it("coalesces waiting pieces by joining only (no premature split), never runs two calls at once, and delivers last words before stop", async () => {
    const words = new Map<number, string>([
      [300, "first"],
      [600, "second"],
      [900, "third"],
      [1_200, "fourth"],
    ]);
    let inFlight = 0;
    let maxInFlight = 0;
    const firstCallStarted = makeDeferred();
    const releaseFirstCall = makeDeferred();
    let callCount = 0;
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      callCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (callCount === 1) {
          firstCallStarted.resolve();
          await releaseFirstCall.promise;
        }
        const pcm = await decodeWavFile(p.filePath);
        const text = detectFrequencies(pcm)
          .map((hz) => words.get(hz))
          .filter(Boolean)
          .join(" ");
        return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
      } finally {
        inFlight -= 1;
      }
    });

    const { started, events } = await startChunked("conn-settle-slow-coalesce");
    const p1 = pushWav("conn-settle-slow-coalesce", started.dictationId, tonePcm(2_000, 300), transcribeFile);
    await firstCallStarted.promise;

    // Piece 2 even includes a pause, while pieces 3 and 4 wait behind it; only piece 4 runs the split & draft.
    const p2 = pushWav(
      "conn-settle-slow-coalesce",
      started.dictationId,
      Buffer.concat([tonePcm(1_000, 600), silencePcm(800), tonePcm(1_500, 900)]),
      transcribeFile,
    );
    const p3 = pushWav("conn-settle-slow-coalesce", started.dictationId, tonePcm(1_000, 900), transcribeFile);
    const p4 = pushWav("conn-settle-slow-coalesce", started.dictationId, tonePcm(1_500, 1_200), transcribeFile);
    const stopP = stopDictationSession({ connId: "conn-settle-slow-coalesce", dictationId: started.dictationId });

    releaseFirstCall.resolve();
    await Promise.all([p1, p2, p3, p4, stopP]);

    // Never two calls at once; pieces 2 & 3 only joined, piece 4 ran settled final + open interim before stop.
    expect(maxInFlight).toBe(1);
    expect(transcribeFile).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "first" },
      { dictationId: started.dictationId, kind: "final", text: "first second" },
      { dictationId: started.dictationId, kind: "interim", text: "third fourth" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("flushes open sound as final before an undecodable piece, and keeps open sound if a call in that list fails", async () => {
    const words = new Map<number, string>([
      [300, "one"],
      [600, "two"],
      [900, "three"],
    ]);
    const decodeOrFallback = async (filePath: string) => {
      const raw = await fsp.readFile(filePath);
      const wav = tryDecodePcm16WavBuffer(raw);
      if (!wav) {
        return "fallback piece";
      }
      return detectFrequencies(wav.pcm16)
        .map((hz) => words.get(hz))
        .filter(Boolean)
        .join(" ");
    };
    const noFfmpeg = async () => {
      throw new Error("spawn ffmpeg ENOENT");
    };

    // Subcase A: open sound has undrafted words (after failure), then undecodable piece -> open sound final, then piece final.
    let callsA = 0;
    const tfA = vi.fn(async (p: { filePath: string }) => {
      callsA += 1;
      if (callsA === 2) {
        throw new Error("blip");
      }
      return {
        text: await decodeOrFallback(p.filePath),
        provider: "player-one-voice",
        model: "whisper-large-v3-turbo",
      };
    });
    const { started: sA, events: eA } = await startChunked("conn-settle-undecodable-ok");
    await pushWav("conn-settle-undecodable-ok", sA.dictationId, tonePcm(2_000, 300), tfA);
    await pushWav("conn-settle-undecodable-ok", sA.dictationId, tonePcm(2_000, 600), tfA);
    await pushDictationAudio(
      {
        connId: "conn-settle-undecodable-ok",
        dictationId: sA.dictationId,
        audio: Buffer.from("undecodable-webm"),
        mimeType: "audio/webm",
      },
      { transcribeFile: tfA as never, decodePcm16: noFfmpeg },
    );
    expect(eA).toEqual([
      { dictationId: sA.dictationId, kind: "interim", text: "one" },
      { dictationId: sA.dictationId, kind: "error", code: "chunk_transcription_failed", message: "blip", fatal: false },
      { dictationId: sA.dictationId, kind: "final", text: "one two" },
      { dictationId: sA.dictationId, kind: "final", text: "fallback piece" },
    ]);

    // Subcase B: undecodable piece's own call fails after open sound call succeeded -> nothing emitted, open sound kept for next piece.
    let callsB = 0;
    const tfB = vi.fn(async (p: { filePath: string }) => {
      callsB += 1;
      if (callsB === 3) {
        throw new Error("raw piece failed");
      }
      return {
        text: await decodeOrFallback(p.filePath),
        provider: "player-one-voice",
        model: "whisper-large-v3-turbo",
      };
    });
    const { started: sB, events: eB } = await startChunked("conn-settle-undecodable-fail");
    // Call 1: "one" (3 s) -> interim "one"
    await pushWav("conn-settle-undecodable-fail", sB.dictationId, tonePcm(3_000, 300), tfB);
    // Calls 2 & 3: undecodable piece -> call 2 (WAV "one") succeeds, call 3 (raw piece) throws -> nothing emitted, "one" kept.
    await pushDictationAudio(
      {
        connId: "conn-settle-undecodable-fail",
        dictationId: sB.dictationId,
        audio: Buffer.from("undecodable-webm"),
        mimeType: "audio/webm",
      },
      { transcribeFile: tfB as never, decodePcm16: noFfmpeg },
    );
    // Calls 4 & 5: next decoded piece (1 s pause + "three") -> settles kept "one" as final and "three" as interim.
    await pushWav(
      "conn-settle-undecodable-fail",
      sB.dictationId,
      Buffer.concat([silencePcm(1_000), tonePcm(2_000, 900)]),
      tfB,
    );
    expect(eB).toEqual([
      { dictationId: sB.dictationId, kind: "interim", text: "one" },
      {
        dictationId: sB.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "raw piece failed",
        fatal: false,
      },
      { dictationId: sB.dictationId, kind: "final", text: "one" },
      { dictationId: sB.dictationId, kind: "interim", text: "three" },
    ]);
  });

  it("stops immediately on cancel or disconnect while a multi-call list or prepareAudio is running, and keeps text out of logs", async () => {
    const multiPartAudio = Buffer.concat([
      tonePcm(3_000, 300),
      silencePcm(800),
      tonePcm(3_000, 600),
      silencePcm(800),
      tonePcm(2_000, 900),
    ]);

    // 0) Baseline: without cancel/disconnect, the exact same sound runs 3 calls (2 finals + 1 interim).
    const tfBaseline = vi.fn(async () => ({
      text: "part",
      provider: "player-one-voice",
      model: "whisper-large-v3-turbo",
    }));
    const { started: sBase, events: eBase } = await startChunked("conn-settle-multi-baseline");
    await pushWav("conn-settle-multi-baseline", sBase.dictationId, multiPartAudio, tfBaseline);
    expect(tfBaseline).toHaveBeenCalledTimes(3);
    expect(eBase.map((e) => e.kind)).toEqual(["final", "final", "interim"]);
    await stopDictationSession({ connId: "conn-settle-multi-baseline", dictationId: sBase.dictationId });
    expect(activeDictationSessionCount()).toBe(0);

    // 1) Cancel mid-flight during call 1 of a 3-call list -> calls 2 and 3 never run, nothing emitted after closed.
    const startedCancel = makeDeferred();
    const releaseCancel = makeDeferred();
    const tfCancel = vi.fn(async () => {
      startedCancel.resolve();
      await releaseCancel.promise;
      return { text: "must not emit", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });
    const { started: sCancel, events: eCancel } = await startChunked("conn-settle-cancel-multi");
    const pushCancel = pushWav("conn-settle-cancel-multi", sCancel.dictationId, multiPartAudio, tfCancel);
    await startedCancel.promise;
    cancelDictationSession({ connId: "conn-settle-cancel-multi", dictationId: sCancel.dictationId });
    releaseCancel.resolve();
    await pushCancel;

    expect(tfCancel).toHaveBeenCalledTimes(1);
    expect(eCancel).toEqual([{ dictationId: sCancel.dictationId, kind: "closed", reason: "cancelled" }]);
    expect(activeDictationSessionCount()).toBe(0);

    // 2) Disconnect mid-flight during call 1 of a 3-call list -> calls 2 and 3 never run, nothing emitted.
    const startedDrop = makeDeferred();
    const releaseDrop = makeDeferred();
    const tfDrop = vi.fn(async () => {
      startedDrop.resolve();
      await releaseDrop.promise;
      return { text: "must not emit", provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });
    const { started: sDrop, events: eDrop } = await startChunked("conn-settle-drop-multi");
    const pushDrop = pushWav("conn-settle-drop-multi", sDrop.dictationId, multiPartAudio, tfDrop);
    await startedDrop.promise;
    closeDictationSessionsForConn("conn-settle-drop-multi");
    releaseDrop.resolve();
    await pushDrop;

    expect(tfDrop).toHaveBeenCalledTimes(1);
    expect(eDrop).toEqual([]);
    expect(activeDictationSessionCount()).toBe(0);

    // 3) Cancel while prepareAudio is awaiting -> zero provider calls.
    const prepStarted = makeDeferred();
    const prepRelease = makeDeferred();
    const tfPrep = vi.fn(async () => ({
      text: "must not call",
      provider: "player-one-voice",
      model: "whisper-large-v3-turbo",
    }));
    const { started: sPrep, events: ePrep } = await startChunked("conn-settle-cancel-prep");
    const pushPrep = pushWav("conn-settle-cancel-prep", sPrep.dictationId, tonePcm(2_000, 300), tfPrep, {
      prepareAudio: async () => {
        prepStarted.resolve();
        await prepRelease.promise;
        return { kind: "original", durationMs: 2_000 };
      },
    });
    await prepStarted.promise;
    cancelDictationSession({ connId: "conn-settle-cancel-prep", dictationId: sPrep.dictationId });
    prepRelease.resolve();
    await pushPrep;
    expect(tfPrep).not.toHaveBeenCalled();
    expect(ePrep).toEqual([{ dictationId: sPrep.dictationId, kind: "closed", reason: "cancelled" }]);

    // 4) Log privacy sentinel: transcript text never reaches logs across interim or final.
    const canary = "CANARY_DICTATION_SECRET_PHRASE_98765";
    const { started: sLog } = await startChunked("conn-settle-log-privacy");
    await pushWav("conn-settle-log-privacy", sLog.dictationId, multiPartAudio, async () => ({
      text: canary,
      provider: "player-one-voice",
      model: "whisper-large-v3-turbo",
    }));
    await stopDictationSession({ connId: "conn-settle-log-privacy", dictationId: sLog.dictationId });
    expect(logRecords.some((line) => line.includes(canary))).toBe(false);
  });

  it("treats a decoded tiny trailing piece (< 640 bytes) after a transcribed draft as silent with no further call or error at stop", async () => {
    const transcribeFile = vi.fn(async () => ({
      text: "one",
      provider: "player-one-voice",
      model: "whisper-large-v3-turbo",
    }));
    const { started, events } = await startChunked("conn-settle-tiny-piece");
    await pushWav("conn-settle-tiny-piece", started.dictationId, tonePcm(2_500, 300), transcribeFile);
    // 10 ms decoded PCM16 = 320 bytes (< 640 bytes): must be skipped as silent, never treated as undecodable.
    await pushWav("conn-settle-tiny-piece", started.dictationId, tonePcm(10, 300), transcribeFile);
    await stopDictationSession({ connId: "conn-settle-tiny-piece", dictationId: started.dictationId });

    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "one" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("drains a piece that arrives while stopDictationSession is waiting so all words land without error", async () => {
    const wordMap: Record<number, string> = { 300: "one", 600: "two" };
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      const text = detectFrequencies(pcm)
        .map((hz) => wordMap[hz] ?? `f${hz}`)
        .join(" ");
      return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const piece1InDecode = makeDeferred();
    const releasePiece1Decode = makeDeferred();
    let decodeCount = 0;
    const gatedDecode = async (filePath: string) => {
      decodeCount += 1;
      if (decodeCount === 1) {
        piece1InDecode.resolve();
        await releasePiece1Decode.promise;
      }
      return await decodeWavFile(filePath);
    };

    const { started, events } = await startChunked("conn-settle-stop-race");
    const push1 = pushWav("conn-settle-stop-race", started.dictationId, tonePcm(2_000, 300), transcribeFile, {
      decodePcm16: gatedDecode,
    });
    await piece1InDecode.promise;

    // Stop begins awaiting job 1; then piece 2 arrives while stop is waiting.
    const stopPromise = stopDictationSession({ connId: "conn-settle-stop-race", dictationId: started.dictationId });
    const push2 = pushWav("conn-settle-stop-race", started.dictationId, tonePcm(2_000, 600), transcribeFile, {
      decodePcm16: gatedDecode,
    });
    releasePiece1Decode.resolve();
    await Promise.all([push1, push2, stopPromise]);

    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "one two" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("emits one fatal error before closed when idle timeout expires after a failed piece", async () => {
    const closed = makeDeferred();
    const { started, events } = await startChunked("conn-settle-idle-after-fail", {
      idleTimeoutMs: 120,
      onEvent: (e) => {
        if (e.kind === "closed") {
          closed.resolve();
        }
      },
    });

    await pushWav(
      "conn-settle-idle-after-fail",
      started.dictationId,
      tonePcm(2_000, 300),
      async () => {
        throw new Error("temporary outage");
      },
      { idleTimeoutMs: 120 },
    );
    await closed.promise;

    expect(events).toEqual([
      {
        dictationId: started.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "temporary outage",
        fatal: false,
      },
      {
        dictationId: started.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: LOST_WORDS_MSG,
        fatal: true,
      },
      { dictationId: started.dictationId, kind: "closed", reason: "idle_timeout" },
    ]);
  });

  it("finds the pause across silent pieces between two sentences while capping each silent piece to 1 s", async () => {
    const wordMap: Record<number, string> = { 300: "one", 600: "two" };
    const seenLengthsMs: number[] = [];
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      seenLengthsMs.push(Math.round(pcm.byteLength / BYTES_PER_MS));
      const text = detectFrequencies(pcm)
        .map((hz) => wordMap[hz] ?? `f${hz}`)
        .join(" ");
      return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started, events } = await startChunked("conn-settle-silent-between");
    await pushWav("conn-settle-silent-between", started.dictationId, tonePcm(3_000, 300), transcribeFile);
    // Four 3.5 s silent pieces (14 s raw silence) must be skipped and capped to 1 s each (4 s total pause).
    for (let i = 0; i < 4; i += 1) {
      await pushWav("conn-settle-silent-between", started.dictationId, silencePcm(3_500), transcribeFile);
    }
    expect(transcribeFile).toHaveBeenCalledTimes(1);

    await pushWav("conn-settle-silent-between", started.dictationId, tonePcm(2_000, 600), transcribeFile);
    expect(transcribeFile).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "one" },
      { dictationId: started.dictationId, kind: "final", text: "one" },
      { dictationId: started.dictationId, kind: "interim", text: "two" },
    ]);
    // With 4 x 1 s silence, midpoint is at 5 s -> rest has 2 s leading silence + 2 s speech (~4 s, well under 5 s).
    expect(seenLengthsMs[2]).toBeLessThan(5_000);
  });

  it("keeps runInTurnUseScope, language, and prompt on every interim, settled final, retry, and fallback call", async () => {
    const seen: Array<{ scope: unknown; language?: string; prompt?: string }> = [];
    let call = 0;
    const transcribeFile = vi.fn(async (p: { language?: string; prompt?: string }) => {
      call += 1;
      seen.push({ scope: currentTurnUseScope() ?? null, language: p.language, prompt: p.prompt });
      if (call === 2) {
        throw new Error("transient error");
      }
      return { text: `ok-${call}`, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started } = await startChunked("conn-settle-scope", {
      language: "fr",
      prompt: "Custom vocabulary hint",
      turnContext: { outside: false, unattended: false },
    });

    // Call 1: interim
    await pushWav("conn-settle-scope", started.dictationId, tonePcm(2_000, 400), transcribeFile);
    // Call 2: failed retryable call
    await pushWav("conn-settle-scope", started.dictationId, tonePcm(1_000, 400), transcribeFile);
    // Calls 3 & 4: pause-split final + interim recovery
    await pushWav(
      "conn-settle-scope",
      started.dictationId,
      Buffer.concat([silencePcm(800), tonePcm(1_500, 700)]),
      transcribeFile,
    );
    // Calls 5 & 6: undecodable piece flushes open sound (call 5) + raw piece fallback (call 6)
    await pushDictationAudio(
      {
        connId: "conn-settle-scope",
        dictationId: started.dictationId,
        audio: Buffer.from("raw-fallback"),
        mimeType: "audio/webm",
      },
      {
        transcribeFile: transcribeFile as never,
        decodePcm16: async () => {
          throw new Error("no ffmpeg");
        },
      },
    );

    expect(seen).toHaveLength(6);
    for (const entry of seen) {
      expect(entry).toEqual({
        scope: { outside: false, unattended: false },
        language: "fr",
        prompt: "Custom vocabulary hint",
      });
    }
  });

  it("resetBuffer between two pieces drops the edited draft without doubling or missing words, and costs no paid call", async () => {
    const words = new Map<number, string>([
      [300, "first"],
      [600, "second"],
    ]);
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      const pcm = await decodeWavFile(p.filePath);
      const text = detectFrequencies(pcm)
        .map((hz) => words.get(hz))
        .filter(Boolean)
        .join(" ");
      return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started, events } = await startChunked("conn-settle-edit-between");
    // Piece 1 -> active draft "first".
    await pushWav("conn-settle-edit-between", started.dictationId, tonePcm(2_000, 300), transcribeFile);
    expect(transcribeFile).toHaveBeenCalledTimes(1);

    // Edit with nothing in flight through the RPC handler (empty audioBase64 + resetBuffer: true) -> no paid call.
    const handlers = createVoiceDictationHandlers({
      transcribeFile: transcribeFile as never,
      decodePcm16: decodeWavFile,
    });
    const respond = vi.fn();
    await handlers["voice.dictation.audio"]({
      params: { dictationId: started.dictationId, audioBase64: "", resetBuffer: true },
      respond,
      client: { connId: "conn-settle-edit-between" } as never,
      context: {} as never,
    } as never);
    expect(respond).toHaveBeenCalledWith(true, { ok: true });
    expect(transcribeFile).toHaveBeenCalledTimes(1);

    // Piece 2 arrives -> transcribes ONLY "second" (no "first" repeated, no word missing).
    await pushWav("conn-settle-edit-between", started.dictationId, tonePcm(2_000, 600), transcribeFile);
    await stopDictationSession({ connId: "conn-settle-edit-between", dictationId: started.dictationId });
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "first" },
      { dictationId: started.dictationId, kind: "interim", text: "second" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("resetBuffer with nothing in flight after a silent tail costs no paid call and stops cleanly", async () => {
    const transcribeFile = vi.fn(async () => ({
      text: "hello",
      provider: "player-one-voice",
      model: "whisper-large-v3-turbo",
    }));

    const { started, events } = await startChunked("conn-settle-edit-idle");
    await pushWav("conn-settle-edit-idle", started.dictationId, tonePcm(2_000, 300), transcribeFile);
    await pushWav("conn-settle-edit-idle", started.dictationId, silencePcm(3_500), transcribeFile);
    expect(transcribeFile).toHaveBeenCalledTimes(1);

    await pushDictationAudio(
      { connId: "conn-settle-edit-idle", dictationId: started.dictationId, audio: Buffer.alloc(0), resetBuffer: true },
      { transcribeFile: transcribeFile as never, decodePcm16: decodeWavFile },
    );
    await stopDictationSession({ connId: "conn-settle-edit-idle", dictationId: started.dictationId });

    expect(transcribeFile).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "hello" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("resetBuffer while a piece is in flight suppresses stale draft, transcribes the kept last words, and stops without warning", async () => {
    const words = new Map<number, string>([
      [300, "stroe"],
      [600, "three apples"],
    ]);
    const secondStarted = makeDeferred();
    const releaseSecond = makeDeferred();
    let call = 0;
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      call += 1;
      if (call === 2) {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      const pcm = await decodeWavFile(p.filePath);
      const text = detectFrequencies(pcm)
        .map((hz) => words.get(hz))
        .filter(Boolean)
        .join(" ");
      return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started, events } = await startChunked("conn-settle-edit-inflight");
    await pushWav("conn-settle-edit-inflight", started.dictationId, tonePcm(2_000, 300), transcribeFile);

    // Piece 2 is in flight transcribing "stroe three apples".
    const p2 = pushWav("conn-settle-edit-inflight", started.dictationId, tonePcm(2_000, 600), transcribeFile);
    await secondStarted.promise;

    // User edits the draft while piece 2 is in flight, then stops speaking and clicks Stop.
    const resetP = pushDictationAudio(
      {
        connId: "conn-settle-edit-inflight",
        dictationId: started.dictationId,
        audio: Buffer.alloc(0),
        resetBuffer: true,
      },
      { transcribeFile: transcribeFile as never, decodePcm16: decodeWavFile },
    );
    const stopP = stopDictationSession({ connId: "conn-settle-edit-inflight", dictationId: started.dictationId });

    releaseSecond.resolve();
    await Promise.all([p2, resetP, stopP]);

    // Stale "stroe three apples" was suppressed; the queued empty reset transcribed kept "three apples" before closed, with no error.
    expect(transcribeFile).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "stroe" },
      { dictationId: started.dictationId, kind: "interim", text: "three apples" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });

  it("keeps the unspoken sound and emits warning when the post-edit re-transcription call fails", async () => {
    const words = new Map<number, string>([
      [300, "stroe"],
      [600, "three apples"],
      [900, "please"],
    ]);
    const secondStarted = makeDeferred();
    const releaseSecond = makeDeferred();
    let call = 0;
    const transcribeFile = vi.fn(async (p: { filePath: string }) => {
      call += 1;
      if (call === 2) {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      if (call === 3) {
        throw new Error("upstream down");
      }
      const pcm = await decodeWavFile(p.filePath);
      const text = detectFrequencies(pcm)
        .map((hz) => words.get(hz))
        .filter(Boolean)
        .join(" ");
      return { text, provider: "player-one-voice", model: "whisper-large-v3-turbo" };
    });

    const { started, events } = await startChunked("conn-settle-edit-inflight-fail");
    await pushWav("conn-settle-edit-inflight-fail", started.dictationId, tonePcm(2_000, 300), transcribeFile);

    const p2 = pushWav("conn-settle-edit-inflight-fail", started.dictationId, tonePcm(2_000, 600), transcribeFile);
    await secondStarted.promise;

    const resetP = pushDictationAudio(
      {
        connId: "conn-settle-edit-inflight-fail",
        dictationId: started.dictationId,
        audio: Buffer.alloc(0),
        resetBuffer: true,
      },
      { transcribeFile: transcribeFile as never, decodePcm16: decodeWavFile },
    );
    releaseSecond.resolve();
    await Promise.all([p2, resetP]);

    // Call 3 failed -> non-fatal warning emitted and "three apples" kept (without old "stroe").
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "stroe" },
      {
        dictationId: started.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "upstream down",
        fatal: false,
      },
    ]);

    // Next piece recovers the kept "three apples" + "please" without doubling "stroe".
    await pushWav("conn-settle-edit-inflight-fail", started.dictationId, tonePcm(2_000, 900), transcribeFile);
    await stopDictationSession({ connId: "conn-settle-edit-inflight-fail", dictationId: started.dictationId });
    expect(events).toEqual([
      { dictationId: started.dictationId, kind: "interim", text: "stroe" },
      {
        dictationId: started.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "upstream down",
        fatal: false,
      },
      { dictationId: started.dictationId, kind: "interim", text: "three apples please" },
      { dictationId: started.dictationId, kind: "closed", reason: "stopped" },
    ]);
  });
});
