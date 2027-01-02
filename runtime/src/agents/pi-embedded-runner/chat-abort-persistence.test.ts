import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as abortRecordTesting, takeRecentSessionAbort } from "../session-abort-record.js";
import {
  __testing,
  discardPendingChatAbortPersistence,
  persistPendingChatAbortToSessionManager,
  persistPendingChatAbortToTranscript,
  queuePendingChatAbortPersistence,
} from "./chat-abort-persistence.js";

type TestEntry = {
  type: "message";
  id: string;
  message: Record<string, unknown>;
};

function createSessionManagerHarness() {
  const entries: TestEntry[] = [];
  const appendMessage = vi.fn((message: Record<string, unknown>) => {
    const id = `message-${entries.length + 1}`;
    entries.push({ type: "message", id, message });
    return id;
  });
  return {
    entries,
    appendMessage,
    sessionManager: {
      appendMessage,
    } as unknown as Pick<SessionManager, "appendMessage">,
  };
}

describe("chat abort persistence", () => {
  beforeEach(() => {
    __testing.reset();
    abortRecordTesting.reset();
  });

  it("persists a partial and notice through the caller-owned session manager", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      partialText: "Partial reply",
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });
    const stoppedAt = __testing.peek("run-1")?.queuedAt;

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-1",
        sessionId: "session-1",
        sessionFile: "/tmp/session-1.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(2);
    expect(harness.entries[0]?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Partial reply" }],
      idempotencyKey: "run-1:assistant",
      playerOneAbort: {
        aborted: true,
        origin: "rpc",
        runId: "run-1",
      },
    });
    expect(harness.entries[1]?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "[Response interrupted by user]" }],
      idempotencyKey: `run-1:${stoppedAt}:abort-notice`,
      // The marker the chat draws its line from: why, and when the stop was
      // asked for.
      playerOneSystem: {
        type: "abort",
        data: { reason: "user_stop", interruptedAt: stoppedAt },
      },
    });
    expect(stoppedAt).toEqual(expect.any(Number));
    expect(__testing.peek("run-1")).toBeUndefined();
  });

  it("writes one stop once: the same stop asked for twice before the run unwinds, and persisted twice", () => {
    const harness = createSessionManagerHarness();
    const pending = {
      runId: "run-repeat",
      sessionId: "session-repeat",
      sessionKey: "agent:main:main",
      partialText: "Partial reply",
      abortOrigin: "rpc" as const,
      abortReason: "user_stop" as const,
    };
    queuePendingChatAbortPersistence(pending);
    queuePendingChatAbortPersistence(pending);
    const persist = () =>
      persistPendingChatAbortToSessionManager({
        runId: pending.runId,
        sessionId: pending.sessionId,
        sessionFile: "/tmp/session-repeat.jsonl",
        sessionManager: harness.sessionManager,
      });
    expect(persist()).toBe(true);
    expect(persist()).toBe(false);

    expect(harness.entries).toHaveLength(2);
    expect(harness.appendMessage).toHaveBeenCalledTimes(2);
  });

  // T-0133da574a66: a scheduled task's runs in a chat share one run id (the session's). On mai at 01:18 and 01:19 on
  // 27 Nov two stops of that chat's scheduled run a minute apart wrote one line: the second was taken for the first.
  it("writes each stop of a run that reuses its id, within the minutes a stop is remembered", () => {
    vi.useFakeTimers();
    try {
      const harness = createSessionManagerHarness();
      const stop = (abortReason: "user_stop" | "superseded") => {
        queuePendingChatAbortPersistence({
          runId: "run-scheduled",
          sessionId: "session-scheduled",
          sessionKey: "agent:main:main",
          abortOrigin: "rpc",
          abortReason,
        });
        return persistPendingChatAbortToSessionManager({
          runId: "run-scheduled",
          sessionId: "session-scheduled",
          sessionFile: "/tmp/session-scheduled.jsonl",
          sessionManager: harness.sessionManager,
        });
      };
      vi.setSystemTime(new Date("2026-11-27T00:18:14Z"));
      expect(stop("user_stop")).toBe(true);
      vi.setSystemTime(new Date("2026-11-27T00:19:37Z"));
      expect(stop("superseded")).toBe(true);

      expect(harness.entries.map((entry) => entry.message.content)).toEqual([
        [{ type: "text", text: "[Response interrupted by user]" }],
        [{ type: "text", text: expect.stringMatching(/^\[Response interrupted: /u) }],
      ]);
      expect(
        harness.entries.map((entry) => (entry.message.playerOneSystem as { data: { reason: string } }).data.reason),
      ).toEqual(["user_stop", "superseded"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes the notice without fabricating a blank partial", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-stop",
      sessionId: "session-stop",
      sessionKey: "agent:main:main",
      partialText: " \n ",
      abortOrigin: "stop-command",
      abortReason: "stop_command",
    });

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-stop",
        sessionId: "session-stop",
        sessionFile: "/tmp/session-stop.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(1);
    expect(harness.entries[0]?.message).toMatchObject({
      content: [{ type: "text", text: "[Response interrupted: Stopped by command.]" }],
      idempotencyKey: expect.stringMatching(/^run-stop:\d+:abort-notice$/u),
    });
  });

  it("tells the next turn a superseded reply will not restart automatically, without naming a scheduled task or an action", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-superseded",
      sessionId: "session-superseded",
      sessionKey: "agent:main:main",
      abortOrigin: "rpc",
      abortReason: "superseded",
    });
    const stoppedAt = __testing.peek("run-superseded")?.queuedAt;

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-superseded",
        sessionId: "session-superseded",
        sessionFile: "/tmp/session-superseded.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(1);
    const content = harness.entries[0]?.message.content as Array<{ type: string; text: string }> | undefined;
    const text = content?.[0]?.text ?? "";
    expect(text).toBe(
      "[Response interrupted: Replaced by a newer message. " +
        "The turn above was stopped and will not be restarted automatically.]",
    );
    expect(text.toLowerCase()).not.toContain("scheduled");
    expect(text.toLowerCase()).not.toContain("unfinished");
    expect(text.toLowerCase()).not.toContain("check whether");
    expect(harness.entries[0]?.message).toMatchObject({
      role: "assistant",
      playerOneSystem: {
        type: "abort",
        data: { reason: "superseded", interruptedAt: stoppedAt },
      },
    });
  });

  it("keeps the no-auto-restart wording limited to superseded aborts", () => {
    const cases = [
      { abortReason: "user_stop" as const, expected: "[Response interrupted by user]" },
      { abortReason: "stop_command" as const, expected: "[Response interrupted: Stopped by command.]" },
      { abortReason: "sessions_yield" as const, expected: "[Response interrupted: Paused to handle another task.]" },
      { abortReason: "request_timeout" as const, expected: "[Response interrupted: The response timed out.]" },
    ];

    for (const [index, entry] of cases.entries()) {
      const harness = createSessionManagerHarness();
      const runId = `run-other-${index}`;
      const sessionId = `session-other-${index}`;
      queuePendingChatAbortPersistence({
        runId,
        sessionId,
        sessionKey: "agent:main:main",
        abortOrigin: entry.abortReason === "stop_command" ? "stop-command" : "rpc",
        abortReason: entry.abortReason,
      });

      expect(
        persistPendingChatAbortToSessionManager({
          runId,
          sessionId,
          sessionFile: `/tmp/${sessionId}.jsonl`,
          sessionManager: harness.sessionManager,
        }),
      ).toBe(true);

      const content = harness.entries[0]?.message.content as Array<{ type: string; text: string }> | undefined;
      const text = content?.[0]?.text ?? "";
      expect(text).toBe(entry.expected);
      expect(text).not.toContain("will not be restarted automatically");
    }
  });
});

/**
 * A chat's first turn is registered for Stop before its session exists: the
 * gateway holds the run's id where the session's id belongs
 * (`sessionId: entry?.sessionId ?? clientRunId` in chat.send). The session the
 * run then creates has an id the stop never saw, so matching on the id alone
 * wrote no notice at all, and the stopped reply read as one that simply ended
 * (mai, 2026-11-11: a Stop on the first turn of a chat the web chat had just
 * opened).
 */
describe("a stop asked for before the run's session had an id", () => {
  beforeEach(() => {
    __testing.reset();
    abortRecordTesting.reset();
  });

  function queueFirstTurnStop(sessionKey: string) {
    queuePendingChatAbortPersistence({
      runId: "run-first",
      // What chat.send records when the chat has no session yet.
      sessionId: "run-first",
      sessionKey,
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });
  }

  it("writes the notice into the session that run created, matched on the chat's key", () => {
    const harness = createSessionManagerHarness();
    queueFirstTurnStop("agent:main:dashboard:new-chat");
    const stoppedAt = __testing.peek("run-first")?.queuedAt;

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-first",
        sessionId: "session-made-by-the-run",
        sessionKey: "agent:main:dashboard:new-chat",
        sessionFile: "/tmp/session-made-by-the-run.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(1);
    expect(harness.entries[0]?.message).toMatchObject({
      content: [{ type: "text", text: "[Response interrupted by user]" }],
      playerOneSystem: { type: "abort", data: { reason: "user_stop", interruptedAt: stoppedAt } },
    });
    expect(__testing.peek("run-first")).toBeUndefined();
  });

  it("writes nothing into another chat's session", () => {
    const harness = createSessionManagerHarness();
    queueFirstTurnStop("agent:main:dashboard:new-chat");

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-first",
        sessionId: "session-of-another-chat",
        sessionKey: "agent:main:dashboard:another-chat",
        sessionFile: "/tmp/session-of-another-chat.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(false);
    // Nor when the caller cannot say which chat its run belongs to.
    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-first",
        sessionId: "session-of-another-chat",
        sessionFile: "/tmp/session-of-another-chat.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(false);

    expect(harness.entries).toHaveLength(0);
    // The stop is kept for the run it was asked of.
    expect(__testing.peek("run-first")).toBeDefined();
  });

  it("still holds a stop queued with a session id to that session, whatever the key", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-known",
      sessionId: "session-known",
      sessionKey: "agent:main:dashboard:chat",
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-known",
        sessionId: "session-other",
        sessionKey: "agent:main:dashboard:chat",
        sessionFile: "/tmp/session-other.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(false);
    expect(harness.entries).toHaveLength(0);
  });
});

/**
 * A3 (0.3.206). The transcript notice this module writes is for the person
 * reading the chat. The job layer needs the same fact and has no way to reach
 * it: `subagent_ended` cannot tell an operator stop from a quiet death, which
 * is how two stops were reported as workers "ending without reporting" on
 * 2026-09-07. Queuing the stop is the one place that knows, so it records the
 * reason against the session too.
 */
describe("the stop the job layer reads", () => {
  beforeEach(() => {
    __testing.reset();
    abortRecordTesting.reset();
  });

  it("records the reason against the session when a stop is queued", () => {
    queuePendingChatAbortPersistence({
      runId: "run-stop",
      sessionId: "session-stop",
      sessionKey: "agent:general:job:task",
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });

    expect(takeRecentSessionAbort("agent:general:job:task")?.reason).toBe("user_stop");
  });

  it("withdraws the record when the abort turns out not to have taken", () => {
    // chat.abort discards a queued stop when the controller had already gone.
    // Leaving the record would make the run's own ending read as the
    // operator's doing.
    queuePendingChatAbortPersistence({
      runId: "run-stop",
      sessionId: "session-stop",
      sessionKey: "agent:general:job:task",
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });
    discardPendingChatAbortPersistence("run-stop");

    expect(takeRecentSessionAbort("agent:general:job:task")).toBeNull();
  });
});

describe("a stop of a turn that no attempt is running", () => {
  const run = { runId: "run-1", sessionId: "session-1", sessionKey: "agent:main:main" };
  let dir = "";

  beforeEach(async () => {
    __testing.reset();
    abortRecordTesting.reset();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-abort-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("is written behind the transcript's last entry, once", async () => {
    const sessionFile = path.join(dir, "session-1.jsonl");
    const timestamp = new Date(0).toISOString();
    const lines = [
      { type: "session", version: 3, id: "session-1", timestamp, cwd: dir },
      {
        type: "message",
        id: "asked",
        parentId: null,
        timestamp,
        message: { role: "user", content: "hi", timestamp: 0 },
      },
    ];
    await fs.writeFile(sessionFile, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    queuePendingChatAbortPersistence({ ...run, abortOrigin: "rpc", abortReason: "user_stop" });

    expect(await persistPendingChatAbortToTranscript({ ...run, sessionFile })).toBe(true);
    expect(await persistPendingChatAbortToTranscript({ ...run, sessionFile })).toBe(false);

    const written = (await fs.readFile(sessionFile, "utf8")).trimEnd().split("\n").slice(lines.length);
    expect(written.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({
        parentId: "asked",
        message: expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "[Response interrupted by user]" }],
        }),
      }),
    ]);
  });

  it("leaves the transcript alone when nobody stopped the run", async () => {
    const sessionFile = path.join(dir, "never-made.jsonl");

    expect(await persistPendingChatAbortToTranscript({ ...run, sessionFile })).toBe(false);
    await expect(fs.stat(sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
