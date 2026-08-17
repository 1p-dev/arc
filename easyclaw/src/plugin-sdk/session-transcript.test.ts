import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEasySessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { appendTranscriptMessage } from "./session-transcript.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createHeaderOnlyTranscript(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-plugin-transcript-"));
  tempDirs.push(directory);
  const sessionFilePath = path.join(directory, "session.jsonl");
  const header = createEasySessionTranscriptHeader({
    sessionId: "header-only-session",
    cwd: directory,
    timestamp: "2026-07-20T00:00:00.000Z",
  });
  fs.writeFileSync(sessionFilePath, `${JSON.stringify(header)}\n`, "utf8");
  return sessionFilePath;
}

describe("appendTranscriptMessage", () => {
  it("persists the first user message in a header-only session", () => {
    const sessionFilePath = createHeaderOnlyTranscript();

    const messageId = appendTranscriptMessage(sessionFilePath, {
      role: "user",
      content: "Voice transcript",
      timestamp: 1,
    });

    const entries = fs
      .readFileSync(sessionFilePath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      type: "message",
      id: messageId,
      message: {
        role: "user",
        content: "Voice transcript",
        timestamp: 1,
      },
    });
  });

  it("throws when the first message was not persisted", () => {
    const sessionFilePath = createHeaderOnlyTranscript();
    // pi 0.8x has two write paths out of open(): _persist appends directly
    // (open() marks the manager flushed) and _rewriteFile rewrites the full
    // file (used by flushSessionManagerWithoutAssistant). Simulating a
    // persistence failure means stubbing both.
    vi.spyOn(
      SessionManager.prototype as unknown as { _persist: () => void },
      "_persist",
    ).mockImplementation(() => undefined);
    vi.spyOn(
      SessionManager.prototype as unknown as { _rewriteFile: () => void },
      "_rewriteFile",
    ).mockImplementation(() => undefined);

    expect(() =>
      appendTranscriptMessage(sessionFilePath, {
        role: "user",
        content: "Voice transcript",
        timestamp: 1,
      }),
    ).toThrow(/Transcript append was not persisted/);

    expect(fs.readFileSync(sessionFilePath, "utf8").trimEnd().split("\n")).toHaveLength(1);
  });
});
