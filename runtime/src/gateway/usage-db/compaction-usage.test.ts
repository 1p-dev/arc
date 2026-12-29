import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CacheCallAgent } from "../../agents/compaction-cache-call.js";
import { buildPlayerOneCompactorRequest, runPlayerOneCompactorCall } from "../../agents/compactor-call.js";
import { runAttemptCompactionCacheCall } from "../../agents/pi-embedded-runner/run/compaction-cache-call-seam.js";
import { rememberInternalServedAccount } from "../../agents/providers/served-model-capture.js";
import { setSystemUsageSink } from "../../agents/usage-sink.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./database.js";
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

function agent(options?: {
  servedAccount?: string;
  routerTrace?: { authIndex: string; requestId: string };
  provider?: string;
}): CacheCallAgent {
  const provider = options?.provider ?? "anthropic";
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
      model: { provider, id: "fixture-flagship", api: "anthropic-messages" },
      thinkingLevel: "off",
      tools: [],
      messages,
    },
    convertToLlm: (input: AgentMessage[]) => input,
    streamFunction: () => ({
      result: async () => {
        const reply = {
          role: "assistant",
          provider,
          model: "fixture-flagship",
          stopReason: "stop",
          content: [{ type: "text", text: "## Goal\n- finish the report" }],
          usage: { input: 1_844, cacheRead: 697_766, cacheWrite: 0, output: 12_373 },
          ...(options?.routerTrace ? { routerTrace: options.routerTrace } : {}),
          timestamp: now,
        } as unknown as AssistantMessage;
        if (options?.servedAccount) {
          rememberInternalServedAccount(reply, options.servedAccount);
        }
        return reply;
      },
    }),
    transport: "sse",
  } as unknown as CacheCallAgent;
}

function call(
  sessionKey: string | undefined,
  options?: {
    authProfileId?: string;
    servedAccount?: string;
    routerTrace?: { authIndex: string; requestId: string };
    provider?: string;
  },
) {
  const live = agent(options);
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
    ...(options?.authProfileId ? { authProfileId: options.authProfileId } : {}),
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

  it("records the hashed account_ref and router trace on cache-call compaction rows", async () => {
    const trace = { authIndex: "8640a1b2c3d4e5f6", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" };
    await call(SESSION_KEY, {
      authProfileId: "anthropic:via:cliproxy:a5",
      servedAccount: "anthropic:via:cliproxy:a5",
      routerTrace: trace,
    });
    await call(SESSION_KEY, { authProfileId: "anthropic:work" });

    const rows = getUsageDb()
      .prepare(
        "SELECT account_ref, router_auth_index, router_request_id, router_provider FROM usage_events ORDER BY id",
      )
      .all();
    expect(rows).toEqual([
      {
        account_ref: redactIdentifier("anthropic:via:cliproxy:a5"),
        router_auth_index: trace.authIndex,
        router_request_id: trace.requestId,
        router_provider: "cliproxy",
      },
      {
        account_ref: redactIdentifier("anthropic:work"),
        router_auth_index: null,
        router_request_id: null,
        router_provider: null,
      },
    ]);
  });

  it("records the hashed account_ref and router trace on separate-compactor rows", async () => {
    const trace = { authIndex: "5820a1b2c3d4e5f6", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0d" };
    const compactorModel = {
      id: "fixture-flagship",
      name: "Fixture",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://invalid.test",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 8_000,
    } as Model<"anthropic-messages">;
    await runPlayerOneCompactorCall({
      model: compactorModel,
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "Summarize.",
        userEnvelope: "history",
        estimatedFixedInputTokens: 100,
        estimatedSourceInputTokens: 500,
      }),
      signal: new AbortController().signal,
      contextWindowTokens: 100_000,
      sessionKey: SESSION_KEY,
      authProfileId: "anthropic:via:cliproxy:a3",
      complete: async () =>
        ({
          role: "assistant",
          provider: "anthropic",
          api: "anthropic-messages",
          model: "fixture-flagship",
          stopReason: "stop",
          content: [{ type: "text", text: "## Goal\n- summary" }],
          usage: {
            input: 500,
            output: 120,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 620,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          routerTrace: trace,
          timestamp: now,
        }) as unknown as AssistantMessage,
    });

    const rows = getUsageDb()
      .prepare(
        "SELECT session_key, account_ref, router_auth_index, router_request_id, router_provider FROM usage_events ORDER BY id",
      )
      .all();
    expect(rows).toEqual([
      {
        session_key: SESSION_KEY,
        account_ref: redactIdentifier("anthropic:via:cliproxy:a3"),
        router_auth_index: trace.authIndex,
        router_request_id: trace.requestId,
        router_provider: "cliproxy",
      },
    ]);
  });
});
