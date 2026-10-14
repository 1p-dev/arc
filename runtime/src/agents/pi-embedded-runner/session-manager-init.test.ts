import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { createPlayerOneSessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../../config/sessions/types.js";
import { getSessionTranscriptSeqForEntry, installSessionTranscriptSeqTracker } from "../../sessions/transcript-seq.js";
import { flushSessionManagerWithoutAssistant, prepareSessionManagerForRun } from "./session-manager-init.js";

describe("prepareSessionManagerForRun session metadata", () => {
  it("stamps the Player One session version on a newly created transcript header", async () => {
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
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
    });

    expect(header).toMatchObject({
      id: "new-session",
      cwd: "/workspace",
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
    });
    // A double without pi's private writer (here, or a pinned-pi change) must
    // degrade to pi's own deferred first flush, never throw at run start.
    expect(sessionManager.flushed).toBe(false);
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

    expect(header.playerOneSessionVersion).toBeUndefined();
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

    expect(header.playerOneSessionVersion).toBeUndefined();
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
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    expect(header).toMatchObject({
      id: "authoritative-session",
      cwd: "/workspace",
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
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
        createPlayerOneSessionTranscriptHeader({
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
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });

      sessionManager.appendMessage({
        role: "user",
        content: "Delegated task",
        timestamp: 1,
      });
      // Historically pi 0.82's first flush opened the file with "wx" (exclusive
      // create) and threw EEXIST until the reset branch removed the pre-created
      // file. The reset branch now also rewrites the corrected header at once,
      // so this assistant append is a plain one-line append -- the "wx" path is
      // never reached. The outcome pinned here is unchanged: three rows, in
      // order, one header, no throw.
      expect(() =>
        sessionManager.appendMessage({
          role: "assistant",
          content: [{ type: "text", text: "Reply" }],
          api: "openai-responses",
          provider: "player-one",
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
        createPlayerOneSessionTranscriptHeader({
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
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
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
        provider: "player-one",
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
  it("puts a new session's corrected header on disk as soon as the run is prepared", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-early-flush-"));
    const sessionFile = path.join(dir, "session.jsonl");
    try {
      const sessionManager = SessionManager.open(sessionFile);
      await expect(fs.access(sessionFile)).rejects.toThrow();

      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: false,
        sessionId: "fresh-session",
        cwd: dir,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });

      // The whole point: the transcript exists BEFORE any message, so a reader
      // hitting this session mid-first-turn finds a real (empty) history rather
      // than transcript_not_found.
      const rows = (await fs.readFile(sessionFile, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "session",
        id: "fresh-session",
        cwd: dir,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });
      expect((sessionManager as unknown as { flushed: boolean }).flushed).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("persists and sequences the first user row before any assistant reply", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-first-user-row-"));
    const sessionFile = path.join(dir, "session.jsonl");
    try {
      const sessionManager = SessionManager.open(sessionFile);
      installSessionTranscriptSeqTracker(sessionManager);
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: false,
        sessionId: "fresh-session",
        cwd: dir,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });

      const userMessageId = sessionManager.appendMessage({
        role: "user",
        content: "first message",
        timestamp: 1,
      });

      // On disk immediately, with no assistant in sight...
      const rows = (await fs.readFile(sessionFile, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ type: "message", message: { role: "user", content: "first message" } });
      // ...and sequenced. This is what lets the live push for the user's own row
      // carry a seq, so the browser acknowledges it instead of holding it.
      expect(getSessionTranscriptSeqForEntry(sessionManager, userMessageId)).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("appends the first assistant reply in place with exactly one header", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-first-assistant-"));
    const sessionFile = path.join(dir, "session.jsonl");
    try {
      const sessionManager = SessionManager.open(sessionFile);
      installSessionTranscriptSeqTracker(sessionManager);
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: false,
        sessionId: "fresh-session",
        cwd: dir,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      });
      sessionManager.appendMessage({ role: "user", content: "first message", timestamp: 1 });
      const assistantMessageId = sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Reply" }],
        api: "openai-responses",
        provider: "player-one",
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
      });

      // Pi's first-assistant path used to rewrite the whole buffered tree via an
      // exclusive create. With the header already flushed it must append -- so:
      // header, user, assistant, in order, the header exactly once, and the
      // assistant's seq continues the one-line append proof.
      const rows = (await fs.readFile(sessionFile, "utf8"))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows.map((row) => row.type)).toEqual(["session", "message", "message"]);
      expect(rows.filter((row) => row.type === "session")).toHaveLength(1);
      expect(getSessionTranscriptSeqForEntry(sessionManager, assistantMessageId)).toBe(2);
      // And pi's own reader agrees with what we wrote: it adopts the header's
      // id (getEntries() exposes messages, not the header) and sees both rows.
      const reread = SessionManager.open(sessionFile);
      expect(reread.getSessionId()).toBe("fresh-session");
      expect(reread.getEntries().filter((entry) => entry.type === "message")).toHaveLength(2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
