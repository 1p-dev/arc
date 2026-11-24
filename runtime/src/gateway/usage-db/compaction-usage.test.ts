import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CacheCallAgent } from "../../agents/compaction-cache-call.js";
import { runAttemptCompactionCacheCall } from "../../agents/pi-embedded-runner/run/compaction-cache-call-seam.js";
import { setSystemUsageSink } from "../../agents/usage-sink.js";
import { closeUsageDb, setUsageDbPathForTests } from "./database.js";
import { listUsageEvents } from "./store.js";
import { installSystemUsageRecording } from "./system-usage.js";

// From the attempt's seam to the row: the compaction call the attempt makes
// for a session is recorded in usage.db under that session's key.

const SESSION_KEY = "agent:main:aa:chat";
const now = Date.now();
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-compaction-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  installSystemUsageRecording();
});

afterEach(() => {
  setSystemUsageSink(null);
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function measured(promptTokens: number): AgentMessage {
  return {
    role: "assistant",
    provider: "anthropic",
    model: "fixture-flagship",
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "read", arguments: {} }],
    usage: { input: promptTokens, cacheRead: 0, cacheWrite: 0, output: 5 }, // secret-scan-ok -- token count
    timestamp: now - 1_000,
  } as unknown as AgentMessage;
}

function agent(): CacheCallAgent {
  const messages = [
    { role: "user", content: "write the report", timestamp: now - 60_000 } as AgentMessage,
    measured(50_000),
    {
      role: "toolResult",
      toolCallId: "call_50000",
      toolName: "read",
      content: [{ type: "text", text: "out" }],
    } as unknown as AgentMessage,
    measured(70_000),
  ];
  return {
    state: {
      systemPrompt: "SYSTEM",
      model: { provider: "anthropic", id: "fixture-flagship", api: "anthropic-messages" },
      thinkingLevel: "off",
      tools: [],
      messages,
    },
    convertToLlm: (input: AgentMessage[]) => input,
    streamFunction: () => ({
      result: async () =>
        ({
          role: "assistant",
          provider: "anthropic",
          model: "fixture-flagship",
          stopReason: "stop",
          content: [{ type: "text", text: "## Goal\n- finish the report" }],
          usage: { input: 1_844, cacheRead: 697_766, cacheWrite: 0, output: 12_373 },
          timestamp: now,
        }) as unknown as AssistantMessage,
    }),
    transport: "sse",
  } as unknown as CacheCallAgent;
}

function call(sessionKey: string | undefined) {
  const live = agent();
  return runAttemptCompactionCacheCall({
    agent: live,
    readBranch: () => live.state.messages.map((message, index) => ({ type: "message", id: `e-${index}`, message })),
    contextWindowTokens: 100_000, // secret-scan-ok -- token count
    cacheLifetime: "unknown",
    compaction: undefined,
    summarySize: { targetTokens: 10_000, replyRoomTokens: 20_000 }, // secret-scan-ok -- token count
    reachableTool: () => false,
    signal: new AbortController().signal,
    runId: "run-1",
    sessionKey,
    setCallInFlight: () => undefined,
  });
}

describe("the attempt's compaction call in usage.db", () => {
  it("is recorded under the session's key, with the call's cache figures", async () => {
    expect(await call(SESSION_KEY)).toBeDefined();

    expect(listUsageEvents({ source: "system-call" }).events).toMatchObject([
      {
        subjectId: "compaction",
        sessionKey: SESSION_KEY,
        inputTokens: 1_844,
        outputTokens: 12_373,
        cacheReadTokens: 697_766,
        cacheWriteTokens: 0,
      },
    ]);
  });

  it("is recorded with no key for a call made for no session", async () => {
    await call(undefined);

    expect(listUsageEvents({ source: "system-call" }).events).toMatchObject([{ sessionKey: null }]);
  });
});
