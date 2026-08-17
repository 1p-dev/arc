import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { createEasySessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import { CURRENT_EASY_SESSION_VERSION } from "../../config/sessions/types.js";
import {
  getSessionTranscriptSeqForEntry,
  installSessionTranscriptSeqTracker,
} from "../../sessions/transcript-seq.js";
import {
  flushSessionManagerWithoutAssistant,
  prepareSessionManagerForRun,
} from "./session-manager-init.js";

describe("prepareSessionManagerForRun session metadata", () => {
  it("stamps the Easy session version on a newly created transcript header", async () => {
    const header: Record<string, unknown> = { type: "session", id: "temporary", cwd: "/old" };
    const sessionManager = {
      sessionId: "temporary",
      flushed: false,
      fileEntries: [header],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: false,
      sessionId: "new-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });

    expect(header).toMatchObject({
      id: "new-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });
  });

  it("does not upgrade the header of an existing legacy transcript", async () => {
    const header: Record<string, unknown> = { type: "session", id: "legacy-session", cwd: "/old" };
    const sessionManager = {
      sessionId: "legacy-session",
      flushed: true,
      fileEntries: [header, { type: "message", message: { role: "assistant" } }],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: true,
      sessionId: "legacy-session",
      cwd: "/workspace",
    });

    expect(header.easySessionVersion).toBeUndefined();
  });

  it("does not upgrade a legacy row merely because its transcript is missing", async () => {
    const header: Record<string, unknown> = { type: "session", id: "temporary", cwd: "/old" };
    const sessionManager = {
      sessionId: "temporary",
      flushed: false,
      fileEntries: [header],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: false,
      sessionId: "legacy-session",
      cwd: "/workspace",
    });

    expect(header.easySessionVersion).toBeUndefined();
  });

  it("reconciles a zero-byte transcript header with authoritative session metadata", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-version-"));
    const sessionFile = path.join(dir, "empty.jsonl");
    await fs.writeFile(sessionFile, "", "utf-8");
    const header: Record<string, unknown> = { type: "session", id: "random", cwd: "/old" };
    const sessionManager = {
      sessionId: "random",
      flushed: true,
      fileEntries: [header],
      byId: new Map([["stale", {}]]),
      labelsById: new Map([["stale", "label"]]),
      leafId: "stale",
    };

    try {
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: true,
        sessionId: "authoritative-session",
        cwd: "/workspace",
        easySessionVersion: CURRENT_EASY_SESSION_VERSION,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    expect(header).toMatchObject({
      id: "authoritative-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });
    expect(sessionManager.sessionId).toBe("authoritative-session");
    expect(sessionManager.flushed).toBe(false);
    expect(sessionManager.leafId).toBeNull();
    expect(sessionManager.byId.size).toBe(0);
    expect(sessionManager.labelsById.size).toBe(0);
  });

  it("lets pi's exclusive-create first flush recreate a header-only session file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-header-only-"));
    const sessionFile = path.join(dir, "session.jsonl");
    const sessionId = "subagent-session";
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify(
        createEasySessionTranscriptHeader({
          sessionId,
          cwd: dir,
          timestamp: "2026-07-20T00:00:00.000Z",
        }),
      )}\n`,
      "utf8",
    );

    try {
      const sessionManager = SessionManager.open(sessionFile);
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: true,
        sessionId,
        cwd: dir,
        easySessionVersion: CURRENT_EASY_SESSION_VERSION,
      });

      sessionManager.appendMessage({
        role: "user",
        content: "Delegated task",
        timestamp: 1,
      });
      // pi 0.82's first flush opens the file with "wx" (exclusive create). It
      // threw EEXIST here before the reset branch removed the pre-created file.
      expect(() =>
        sessionManager.appendMessage({
          role: "assistant",
          content: [{ type: "text", text: "Reply" }],
          api: "openai-responses",
          provider: "openclaw",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 2,
        }),
      ).not.toThrow();

      const rows = (await fs.readFile(sessionFile, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ type: "session", id: sessionId });
      expect(rows[1]).toMatchObject({
        type: "message",
        message: { role: "user", content: "Delegated task" },
      });
      expect(rows[2]).toMatchObject({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Reply" }] },
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves injected user-only history when the first agent turn starts", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-user-history-"));
    const sessionFile = path.join(dir, "session.jsonl");
    const sessionId = "voice-session";
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify(
        createEasySessionTranscriptHeader({
          sessionId,
          cwd: dir,
          timestamp: "2026-07-20T00:00:00.000Z",
        }),
      )}\n`,
      "utf8",
    );

    try {
      const initial = SessionManager.open(sessionFile);
      const firstMessageId = initial.appendMessage({
        role: "user",
        content: "First voice chunk",
        timestamp: 1,
      });
      flushSessionManagerWithoutAssistant(initial);

      const sessionManager = SessionManager.open(sessionFile);
      installSessionTranscriptSeqTracker(sessionManager);
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: true,
        sessionId,
        cwd: dir,
        easySessionVersion: CURRENT_EASY_SESSION_VERSION,
      });
      expect(sessionManager.getEntries().some((entry) => entry.id === firstMessageId)).toBe(true);

      sessionManager.appendMessage({
        role: "user",
        content: "Final voice chunk",
        timestamp: 2,
      });
      const assistantMessageId = sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Reply" }],
        api: "openai-responses",
        provider: "openclaw",
        model: "test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 3,
      });
      expect(getSessionTranscriptSeqForEntry(sessionManager, assistantMessageId)).toBe(3);

      const messages = SessionManager.open(sessionFile)
        .getEntries()
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message);
      expect(messages).toMatchObject([
        { role: "user", content: "First voice chunk" },
        { role: "user", content: "Final voice chunk" },
        { role: "assistant", content: [{ type: "text", text: "Reply" }] },
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
