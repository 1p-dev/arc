import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import { openSessionManagerOffLoop } from "../../sessions/session-manager-open.js";
import { isTailLoadedSessionManager } from "../../sessions/session-manager-tail.js";
import { PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE } from "../compaction-scheduler.js";
import { repairSessionFileIfNeeded, resetSessionFileRepairWatermarkForTests } from "../session-file-repair.js";
import { captureTurnInputBoundary, stripSilentAbortedTurn } from "./run/aborted-turn.js";
import { stripSessionsYieldArtifacts } from "./run/attempt.js";
import {
  capturePlayerOneCompactionSafeSeamSnapshot,
  removePlayerOneCompactionSafeSeamSyntheticTail,
} from "./run/attempt.thread-helpers.js";
import { prepareSessionManagerForRun } from "./session-manager-init.js";

const tempDirs: string[] = [];

function createCompactedTranscript(opts: { includePostCompactionAssistant: boolean }): {
  dir: string;
  file: string;
  sessionId: string;
  prefixBytes: Buffer;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-rewrite-prefix-parity-"));
  tempDirs.push(dir);
  const file = path.join(dir, "session.jsonl");
  const sessionId = "00000000-0000-4000-8000-000000000099";

  const preLines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-12-01T10:00:00.000Z",
      cwd: dir,
    }),
    JSON.stringify({
      type: "message",
      id: "pre-u1",
      parentId: null,
      timestamp: "2026-12-01T10:00:01.000Z",
      message: { role: "user", content: "earliest prompt before compaction — must stay byte-identical" },
    }),
    JSON.stringify({
      type: "message",
      id: "pre-a1",
      parentId: "pre-u1",
      timestamp: "2026-12-01T10:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "earliest reply before compaction — unicode café 你好" }],
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        api: "anthropic-messages",
      },
    }),
    JSON.stringify({
      type: "custom",
      id: "pre-ms1",
      parentId: "pre-a1",
      timestamp: "2026-12-01T10:00:03.000Z",
      customType: "model-snapshot",
      data: { timestamp: 1764583203000, provider: "anthropic", modelId: "claude-sonnet-5-5" },
    }),
    JSON.stringify({
      type: "message",
      id: "kept-u2",
      parentId: "pre-ms1",
      timestamp: "2026-12-01T10:01:00.000Z",
      message: { role: "user", content: "kept turn" },
    }),
    JSON.stringify({
      type: "compaction",
      id: "cmp-1",
      parentId: "kept-u2",
      timestamp: "2026-12-01T10:02:00.000Z",
      summary: "Compacted summary of pre-compaction work.",
      firstKeptEntryId: "kept-u2",
      tokensBefore: 120_000,
    }),
  ];

  const postLines: string[] = [];
  if (opts.includePostCompactionAssistant) {
    postLines.push(
      JSON.stringify({
        type: "message",
        id: "post-u3",
        parentId: "cmp-1",
        timestamp: "2026-12-01T10:03:00.000Z",
        message: { role: "user", content: "post-compaction question" },
      }),
      JSON.stringify({
        type: "message",
        id: "post-a3",
        parentId: "post-u3",
        timestamp: "2026-12-01T10:03:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "post-compaction answer" }],
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          api: "anthropic-messages",
        },
      }),
    );
  }

  const prefixText = `${preLines.join("\n")}\n`;
  const fullText = postLines.length > 0 ? `${prefixText}${postLines.join("\n")}\n` : prefixText;
  fs.writeFileSync(file, fullText, "utf-8");
  return { dir, file, sessionId, prefixBytes: Buffer.from(prefixText, "utf-8") };
}

afterEach(() => {
  resetSessionFileRepairWatermarkForTests();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pre-compaction bytes stay identical across all four turn-time rewrite paths", () => {
  it("preserves every pre-compaction byte through prepareSessionManagerForRun (including 0 post-compaction assistants)", async () => {
    const { dir, file, sessionId, prefixBytes } = createCompactedTranscript({
      includePostCompactionAssistant: false,
    });
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load");
    expect(opened.path).toBe("preloaded");

    await prepareSessionManagerForRun({
      sessionManager: opened.manager,
      sessionFile: file,
      hadSessionFile: true,
      sessionId,
      cwd: dir,
    });
    opened.manager.appendMessage({ role: "user", content: "turn after compaction", timestamp: 10_000 });
    opened.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "reply after compaction" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 10_001,
    });

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
  });

  it("preserves every pre-compaction byte through removePlayerOneCompactionSafeSeamSyntheticTail", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load");
    const agentMessages = opened.manager.buildSessionContext().messages.slice();
    const session = { agent: { state: { messages: agentMessages } } };

    const snapshot = capturePlayerOneCompactionSafeSeamSnapshot({
      session,
      sessionManager: opened.manager,
    });
    expect(snapshot).toBeDefined();

    const syntheticError = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "error" as const,
      errorMessage: PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 20_000,
    };
    opened.manager.appendMessage(syntheticError);
    session.agent.state.messages.push(syntheticError as AgentMessage);

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: {
        cause: "trigger",
        requestedAt: 20_000,
        source: "auto",
      } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    expect(removed).toBe(true);

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
  });

  it("preserves every pre-compaction byte through stripSessionsYieldArtifacts", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load");
    const messages = opened.manager.buildSessionContext().messages.slice();

    opened.manager.appendCustomMessageEntry("player-one.sessions_yield_interrupt", "yielded", false);
    const abortedAssistant = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "aborted" as const,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 30_000,
    };
    opened.manager.appendMessage(abortedAssistant);
    messages.push(abortedAssistant as AgentMessage);

    stripSessionsYieldArtifacts({
      messages,
      agent: { state: { messages } },
      sessionManager: opened.manager,
    });

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.toString("utf-8")).not.toContain("player-one.sessions_yield_interrupt");
  });

  it("preserves every pre-compaction byte through stripSilentAbortedTurn", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load");
    const messages = opened.manager.buildSessionContext().messages.slice();
    const session = { agent: { state: { messages } }, sessionManager: opened.manager };

    const boundary = captureTurnInputBoundary(session);
    const silentUser = { role: "user" as const, content: "partial phone utterance", timestamp: 40_000 };
    const silentAbortedAssistant = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "aborted" as const,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 40_001,
    };
    opened.manager.appendMessage(silentUser);
    opened.manager.appendMessage(silentAbortedAssistant);
    session.agent.state.messages.push(silentUser as AgentMessage, silentAbortedAssistant as AgentMessage);

    const removed = stripSilentAbortedTurn({
      session,
      inputIdempotencyKey: undefined,
      turnInputBoundary: boundary,
    });
    expect(removed).toEqual({ assistant: true, input: true });

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.toString("utf-8")).not.toContain("partial phone utterance");
  });
});

describe("compacted-tail open preserves full-file byte identity across all four turn-time rewrite paths", () => {
  it("preserves full file through prepareSessionManagerForRun (0 post-compaction assistants) and no-op _rewriteFile", async () => {
    const { dir, file, sessionId, prefixBytes } = createCompactedTranscript({
      includePostCompactionAssistant: false,
    });
    const originalBytes = fs.readFileSync(file);
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(opened.path).toBe("tail");
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    expect(opened.manager.getEntries().length).toBe(2);

    await prepareSessionManagerForRun({
      sessionManager: opened.manager,
      sessionFile: file,
      hadSessionFile: true,
      sessionId,
      cwd: dir,
    });
    // Still tail-loaded (no rewrite triggered) and file untouched on disk.
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);

    // A direct no-op _rewriteFile rehydrates full disk entries first and keeps the full file byte-identical.
    (opened.manager as unknown as { _rewriteFile: () => void })._rewriteFile();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);

    // Subsequent appends on a fresh tail-open still preserve every pre-compaction byte.
    await repairSessionFileIfNeeded({ sessionFile: file });
    const reopened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(reopened.path).toBe("tail");
    await prepareSessionManagerForRun({
      sessionManager: reopened.manager,
      sessionFile: file,
      hadSessionFile: true,
      sessionId,
      cwd: dir,
    });
    reopened.manager.appendMessage({ role: "user", content: "turn after compaction", timestamp: 10_000 });
    reopened.manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "reply after compaction" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 10_001,
    });
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
  });

  it("rehydrates and stays full-file byte-identical through removePlayerOneCompactionSafeSeamSyntheticTail", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    const originalBytes = fs.readFileSync(file);
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(opened.path).toBe("tail");
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);

    const agentMessages = opened.manager.buildSessionContext().messages.slice();
    const session = { agent: { state: { messages: agentMessages } } };
    const snapshot = capturePlayerOneCompactionSafeSeamSnapshot({
      session,
      sessionManager: opened.manager,
    });
    expect(snapshot).toBeDefined();

    const syntheticError = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "error" as const,
      errorMessage: PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 20_000,
    };
    opened.manager.appendMessage(syntheticError);
    session.agent.state.messages.push(syntheticError as AgentMessage);

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: {
        cause: "trigger",
        requestedAt: 20_000,
        source: "auto",
      } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    expect(removed).toBe(true);
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
  });

  it("rehydrates and stays full-file byte-identical through stripSessionsYieldArtifacts", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    const originalBytes = fs.readFileSync(file);
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(opened.path).toBe("tail");
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);

    const messages = opened.manager.buildSessionContext().messages.slice();
    opened.manager.appendCustomMessageEntry("player-one.sessions_yield_interrupt", "yielded", false);
    const abortedAssistant = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "aborted" as const,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 30_000,
    };
    opened.manager.appendMessage(abortedAssistant);
    messages.push(abortedAssistant as AgentMessage);

    stripSessionsYieldArtifacts({
      messages,
      agent: { state: { messages } },
      sessionManager: opened.manager,
    });
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
  });

  it("rehydrates and stays full-file byte-identical through stripSilentAbortedTurn", async () => {
    const { file, prefixBytes } = createCompactedTranscript({ includePostCompactionAssistant: true });
    const originalBytes = fs.readFileSync(file);
    await repairSessionFileIfNeeded({ sessionFile: file });
    const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
    expect(opened.path).toBe("tail");
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);

    const messages = opened.manager.buildSessionContext().messages.slice();
    const session = { agent: { state: { messages } }, sessionManager: opened.manager };
    const boundary = captureTurnInputBoundary(session);

    const silentUser = { role: "user" as const, content: "partial phone utterance", timestamp: 40_000 };
    const silentAbortedAssistant = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      stopReason: "aborted" as const,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 40_001,
    };
    opened.manager.appendMessage(silentUser);
    opened.manager.appendMessage(silentAbortedAssistant);
    session.agent.state.messages.push(silentUser as AgentMessage, silentAbortedAssistant as AgentMessage);

    const removed = stripSilentAbortedTurn({
      session,
      inputIdempotencyKey: undefined,
      turnInputBoundary: boundary,
    });
    expect(removed).toEqual({ assistant: true, input: true });
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);

    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
  });
});
