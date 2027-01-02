import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { closeDictationSessionsForConn, pushDictationAudio, startDictationSession } from "./sessions.js";
import type { DictationEventPayload } from "./types.js";

const records: string[] = [];
let logDir = "";
let unregisterLog: (() => void) | undefined;

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-chunk-err-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog?.();
  resetLogger();
  fs.rmSync(logDir, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
});

afterEach(() => {
  closeDictationSessionsForConn("conn-chunk-err");
});

describe("dictation.chunk_error log detail", () => {
  it("logs provider, status, code, and redacted reason without leaking secrets", async () => {
    const events: DictationEventPayload[] = [];
    const started = await startDictationSession(
      {
        connId: "conn-chunk-err",
        cfg: {},
        emit: (e) => events.push(e),
      },
      {
        routing: {
          connectedProviders: () => [],
          resolveListeningCandidates: () => [],
          resolveTranscriptionChain: () => [{ provider: "openai", model: "whisper-1" }],
        },
      },
    );
    expect(started.mode).toBe("chunked");

    const fakeToken = ["sk", "proj", "exampletokenvalue1234567890abcd"].join("-");
    await pushDictationAudio(
      {
        connId: "conn-chunk-err",
        dictationId: started.dictationId,
        audio: Buffer.from("audio-bytes"),
        mimeType: "audio/webm",
      },
      {
        prepareAudio: async () => ({ kind: "original" }),
        transcribeFile: async () => {
          throw new FailoverError(`401 Unauthorized for Authorization: Bearer ${fakeToken}`, {
            reason: "auth",
            provider: "openai",
            status: 401,
          });
        },
      },
    );

    const chunkErrorLine = records.find((line) => line.includes("evt=dictation.chunk_error"));
    expect(chunkErrorLine).toBeDefined();
    expect(chunkErrorLine).toContain("provider=openai");
    expect(chunkErrorLine).toContain("status=401");
    expect(chunkErrorLine).toContain("code=auth");
    expect(chunkErrorLine).toContain("reason=");
    expect(chunkErrorLine).not.toContain(fakeToken);
    expect(events.some((e) => e.kind === "error" && e.code === "chunk_transcription_failed")).toBe(true);
  });
});
