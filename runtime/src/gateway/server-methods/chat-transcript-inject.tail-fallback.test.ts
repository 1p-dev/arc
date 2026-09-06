import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Abnormality N6 of the 0.3.195 shakedown: the fall back from the bounded tail
// write to the whole-file `SessionManager` path was silent -- no line, no
// counter, and every refusal reason unobservable from outside the process. The
// reading that was asked to count the falls back had to report "0 by structure,
// not by measurement", which reads exactly like a clean result.
//
// One info line, naming the reason, and nothing at all when the tail path is
// taken -- so a count of the line is a count of the fallback and not of the
// writer being used.

const infoLines: string[] = [];

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) =>
      name === "transcript-tail"
        ? { ...actual.createSubsystemLogger(name), info: (message: string) => infoLines.push(message) }
        : actual.createSubsystemLogger(name),
  };
});

const { appendInjectedUserMessageToTranscript } = await import("./chat-transcript-inject.js");
const { resetSessionTranscriptSeqSeedCacheForTest, seedSessionTranscriptSeqAsync } =
  await import("../../sessions/transcript-seq.js");

function headerLine(cwd: string, version: number): string {
  return `${JSON.stringify({
    type: "session",
    version,
    id: "00000000-0000-4000-8000-000000000000",
    timestamp: new Date(0).toISOString(),
    cwd,
  })}\n`;
}

function messageLine(id: string, parentId: string | null): string {
  return `${JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  })}\n`;
}

describe("the tail-append fallback is observable", () => {
  let root: string;
  let index = 0;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tail-fallback-"));
    resetSessionTranscriptSeqSeedCacheForTest();
    infoLines.length = 0;
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  function transcript(content: string): string {
    index += 1;
    const file = path.join(root, `session-${index}.jsonl`);
    fs.writeFileSync(file, content);
    return file;
  }

  it("names the reason, once, and still writes the entry", async () => {
    const file = transcript(`${headerLine(root, 1)}${messageLine("aaaaaaaa", null)}`);
    await seedSessionTranscriptSeqAsync(file);

    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      message: "a system notice",
      tailAppend: true,
    });

    expect(result.ok).toBe(true);
    expect(infoLines).toHaveLength(1);
    expect(infoLines[0]).toContain("fell back to the SessionManager path");
    expect(infoLines[0]).toContain("reason=header_not_current");
    // The transcript's file name, never the state directory around it.
    expect(infoLines[0]).toContain(`transcript=${path.basename(file)}`);
    expect(infoLines[0]).not.toContain(root);
  });

  it("says nothing when the tail path is taken", async () => {
    const file = transcript(`${headerLine(root, 3)}${messageLine("aaaaaaaa", null)}`);
    await seedSessionTranscriptSeqAsync(file);

    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      message: "a system notice",
      tailAppend: true,
    });

    expect(result.ok).toBe(true);
    expect(infoLines).toEqual([]);
  });

  it("says nothing when the caller never asked for the tail path", async () => {
    const file = transcript(`${headerLine(root, 3)}${messageLine("aaaaaaaa", null)}`);
    await seedSessionTranscriptSeqAsync(file);

    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      message: "an ordinary injected turn",
    });

    expect(result.ok).toBe(true);
    expect(infoLines).toEqual([]);
  });
});
