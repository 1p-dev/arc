import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  addSubagentRunForTests,
  listSubagentRunsForRequester,
  resetSubagentRegistryForTests,
} from "./subagent-registry.js";

const callGatewayMock = vi.fn();
vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

// Team-chat delivery reaches the gateway through the plugin runtime session
// input seam, which is unavailable outside a running runtime. Stub it so
// sessions_send can accept deliveries in this suite.
const sessionInputDeliverMock = vi.fn(async (_params?: unknown) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));
vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({
    sessionInput: {
      deliver: sessionInputDeliverMock,
      ensureTarget: vi.fn(async () => ({})),
      deliveryStatus: vi.fn(async () => ({ status: "queued" })),
      cancel: vi.fn(async () => ({})),
    },
  }),
}));

// Project admission has its own regressions elsewhere; here every registered
// agent is a Project member so team chat can reach the fixture agents.
vi.mock("./agent-project-scope.js", () => ({
  resolveAgentProjectScope: ({ cfg }: { cfg: { agents?: { list?: Array<{ id?: string }> } } }) => ({
    projectId: "default",
    agentIds: new Set(cfg.agents?.list?.flatMap((entry) => (entry.id ? [entry.id] : [])) ?? ["main"]),
  }),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: {
        mainKey: "main",
        scope: "per-sender",
        agentToAgent: { maxPingPongTurns: 2 },
      },
      // Registration authority rejects unregistered target agents before the
      // A2A policy runs, so every agent this suite targets must be listed.
      agents: { list: [{ id: "main" }, { id: "researcher" }] },
      tools: {
        // Keep sessions tools permissive in this suite; dedicated visibility tests cover defaults.
        sessions: { visibility: "all" },
        agentToAgent: { enabled: true },
      },
    }),
    resolveGatewayPort: () => 18789,
  };
});

import "./test-helpers/fast-core-tools.js";
import { __testing as playerOneToolsTesting, createPlayerOneTools } from "./player-one-tools.js";
import { __testing as subagentControlTesting } from "./subagent-control.js";
import { __testing as sessionsResolutionTesting } from "./tools/sessions-resolution.js";

const TEST_CONFIG = {
  session: {
    mainKey: "main",
    scope: "per-sender",
    agentToAgent: { maxPingPongTurns: 2 },
  },
  // Mirror the loadConfig mock: targeted agents must be registered or the
  // registration authority returns status "error" before the A2A policy runs.
  agents: { list: [{ id: "main" }, { id: "researcher" }] },
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true },
  },
} as PlayerOneConfig;

let sessionsModule: typeof import("../config/sessions.js");

describe("sessions tools", () => {
  beforeAll(async () => {
    sessionsModule = await import("../config/sessions.js");
  });

  beforeEach(() => {
    callGatewayMock.mockClear();
    sessionInputDeliverMock.mockClear();
    playerOneToolsTesting.setDepsForTest({
      callGateway: (opts: unknown) => callGatewayMock(opts),
      config: TEST_CONFIG,
    });
    sessionsResolutionTesting.setDepsForTest({
      callGateway: (opts: unknown) => callGatewayMock(opts),
    });
    subagentControlTesting.setDepsForTest({
      callGateway: (opts: unknown) => callGatewayMock(opts),
    });
  });

  it("uses number (not integer) in tool schemas for Gemini compatibility", () => {
    const tools = createPlayerOneTools();
    // Core tools are exposed to agents with the oc_ namespace prefix.
    const byName = (name: string) => {
      const tool = tools.find((candidate) => candidate.name === `oc_${name}`);
      expect(tool).toBeDefined();
      if (!tool) {
        throw new Error(`missing ${name} tool`);
      }
      return tool;
    };

    const schemaProp = (toolName: string, prop: string) => {
      const tool = byName(toolName);
      const schema = tool.parameters as {
        anyOf?: unknown;
        oneOf?: unknown;
        properties?: Record<string, unknown>;
      };
      expect(schema.anyOf).toBeUndefined();
      expect(schema.oneOf).toBeUndefined();

      const properties = schema.properties ?? {};
      const value = properties[prop] as { type?: unknown; maximum?: unknown; anyOf?: unknown } | undefined;
      expect(value).toBeDefined();
      if (!value) {
        throw new Error(`missing ${toolName} schema prop: ${prop}`);
      }
      return value;
    };

    expect(schemaProp("sessions_history", "limit").type).toBe("number");
    const historyFormats = schemaProp("sessions_history", "format").anyOf as Array<unknown>;
    expect(historyFormats).toHaveLength(3);
    expect(historyFormats[0]).toMatchObject({ const: "json", type: "string" });
    expect(historyFormats[1]).toMatchObject({ const: "chat", type: "string" });
    expect(historyFormats[2]).toMatchObject({ const: "summary", type: "string" });
    expect(schemaProp("sessions_history", "includeSystem").type).toBe("boolean");
    expect(schemaProp("sessions_history", "includeReasoning").type).toBe("boolean");
    expect(schemaProp("sessions_history", "includeTurnInfo").type).toBe("boolean");
    expect(schemaProp("sessions_list", "limit").type).toBe("number");
    expect(schemaProp("sessions_list", "activeMinutes").type).toBe("number");
    expect(schemaProp("sessions_list", "messageLimit").type).toBe("number");
    expect(schemaProp("sessions_send", "timeoutSeconds").type).toBe("number");
    expect(schemaProp("sessions_send", "timeoutSeconds").maximum).toBeUndefined();
    expect(schemaProp("agent_chat", "timeoutSeconds").maximum).toBeUndefined();
    expect(schemaProp("sessions_spawn", "thinking").type).toBe("string");
    expect(schemaProp("sessions_spawn", "runTimeoutSeconds").type).toBe("number");
    expect(schemaProp("sessions_spawn", "thread").type).toBe("boolean");
    expect(schemaProp("sessions_spawn", "mode").type).toBe("string");
    expect(schemaProp("sessions_spawn", "sandbox").type).toBe("string");
    expect(schemaProp("sessions_spawn", "streamTo").type).toBe("string");
    expect(schemaProp("sessions_spawn", "runtime").type).toBe("string");
    expect(schemaProp("sessions_spawn", "cwd").type).toBe("string");
    expect(schemaProp("subagents", "recentMinutes").type).toBe("number");
  });

  it("sessions_list filters kinds and includes messages", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "sessions.list") {
        return {
          path: "/tmp/sessions.json",
          sessions: [
            {
              key: "main",
              kind: "direct",
              sessionId: "s-main",
              updatedAt: 10,
              lastChannel: "whatsapp",
            },
            {
              key: "discord:group:dev",
              kind: "group",
              sessionId: "s-group",
              updatedAt: 11,
              channel: "discord",
              displayName: "discord:g-dev",
              status: "running",
              startedAt: 100,
              runtimeMs: 42,
              estimatedCostUsd: 0.0042,
              childSessions: ["agent:main:subagent:worker"],
            },
            {
              key: "cron:job-1",
              kind: "direct",
              sessionId: "s-cron",
              updatedAt: 9,
            },
            { key: "global", kind: "global" },
            { key: "unknown", kind: "unknown" },
          ],
        };
      }
      if (request.method === "chat.history") {
        return {
          messages: [
            { role: "toolResult", content: [] },
            {
              role: "assistant",
              content: [{ type: "text", text: "hi" }],
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_list");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_list tool");
    }

    const result = await tool.execute("call1", { scope: "instance", messageLimit: 1 });
    const details = result.details as {
      sessions?: Array<{
        key?: string;
        channel?: string;
        status?: string;
        startedAt?: number;
        runtimeMs?: number;
        estimatedCostUsd?: number;
        childSessions?: string[];
        messages?: Array<{ role?: string }>;
      }>;
    };
    expect(details.sessions).toHaveLength(3);
    const main = details.sessions?.find((s) => s.key === "main");
    expect(main?.channel).toBe("whatsapp");
    expect(main?.messages?.length).toBe(1);
    expect(main?.messages?.[0]?.role).toBe("assistant");

    const group = details.sessions?.find((s) => s.key === "discord:group:dev");
    expect(group?.status).toBe("running");
    expect(group?.startedAt).toBe(100);
    expect(group?.runtimeMs).toBe(42);
    expect(group?.estimatedCostUsd).toBe(0.0042);
    expect(group?.childSessions).toEqual(["agent:main:subagent:worker"]);

    const cronOnly = await tool.execute("call2", { scope: "instance", full: true, kinds: ["cron"] });
    const cronDetails = cronOnly.details as {
      sessions?: Array<Record<string, unknown>>;
    };
    expect(cronDetails.sessions).toHaveLength(1);
    expect(cronDetails.sessions?.[0]?.kind).toBe("cron");
  });

  it("sessions_list returns saved and derived titles when requested", async () => {
    const sessionKey = "agent:main:aa:project-chat";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: Record<string, unknown> };
      if (request.method === "sessions.list") {
        expect(request.params).toMatchObject({ includeDerivedTitles: true });
        return {
          path: "/tmp/sessions.db",
          sessions: [
            {
              key: sessionKey,
              kind: "direct",
              sessionId: "project-chat-session",
              title: "Saved project title",
              derivedTitle: "Derived from the first user message",
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_list");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_list tool");
    }

    const result = await tool.execute("call-title-1", { scope: "instance", full: true, includeDerivedTitles: true });
    expect(result.details).toMatchObject({
      sessions: [
        {
          key: sessionKey,
          title: "Saved project title",
          derivedTitle: "Derived from the first user message",
        },
      ],
    });
  });

  it("sessions_list keeps derived titles when the authority title is absent", async () => {
    const sessionKey = "agent:main:aa:core-only-chat";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "sessions.list") {
        return {
          path: "/tmp/sessions.db",
          sessions: [
            {
              key: sessionKey,
              kind: "direct",
              sessionId: "core-only-session",
              derivedTitle: "Gateway fallback title",
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_list");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_list tool");
    }

    const result = await tool.execute("call-title-2", { scope: "instance", full: true, includeDerivedTitles: true });
    expect(result.details).toMatchObject({
      sessions: [{ key: sessionKey, derivedTitle: "Gateway fallback title" }],
    });
    expect((result.details as { sessions: Array<{ title?: string }> }).sessions[0]?.title).toBeUndefined();
  });

  it("sessions_list resolves transcriptPath from agent state dir for multi-store listings", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "sessions.list") {
        return {
          path: "(multiple)",
          sessions: [
            {
              key: "main",
              kind: "direct",
              sessionId: "sess-main",
              updatedAt: 12,
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_list");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_list tool");
    }

    const result = await tool.execute("call2b", { scope: "instance", full: true });
    const details = result.details as {
      sessions?: Array<{
        key?: string;
        transcriptPath?: string;
      }>;
    };
    const main = details.sessions?.find((session) => session.key === "main");
    expect(typeof main?.transcriptPath).toBe("string");
    expect(main?.transcriptPath).not.toContain("(multiple)");
    expect(main?.transcriptPath).toContain(path.join("agents", "main", "sessions", "sess-main.jsonl"));
  });

  it("sessions_history filters tool messages by default", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "chat.history") {
        return {
          messages: [
            { role: "toolResult", content: [] },
            { role: "assistant", content: [{ type: "text", text: "ok" }] },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call3", { sessionKey: "main" });
    const details = result.details as { messages?: Array<{ role?: string }> };
    expect(details.messages).toHaveLength(1);
    expect(details.messages?.[0]?.role).toBe("assistant");

    const withTools = await tool.execute("call4", {
      sessionKey: "main",
      includeTools: true,
    });
    const withToolsDetails = withTools.details as { messages?: unknown[] };
    expect(withToolsDetails.messages).toHaveLength(2);
  });

  it("sessions_history caps oversized payloads and strips heavy fields", async () => {
    const oversized = Array.from({ length: 80 }, (_, idx) => ({
      role: "assistant",
      content: [
        {
          type: "text",
          text: `${String(idx)}:${"x".repeat(5000)}`,
        },
        {
          type: "thinking",
          thinking: "y".repeat(7000),
          thinkingSignature: "sig".repeat(4000),
        },
      ],
      details: {
        giant: "z".repeat(12000),
      },
      usage: {
        input: 1,
        output: 1,
      },
    }));
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "chat.history") {
        return { messages: oversized };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call4b", {
      sessionKey: "main",
      includeTools: true,
      includeReasoning: true,
    });
    const details = result.details as {
      messages?: Array<Record<string, unknown>>;
      truncated?: boolean;
      droppedMessages?: boolean;
      contentTruncated?: boolean;
      contentRedacted?: boolean;
      bytes?: number;
    };
    expect(details.truncated).toBe(true);
    expect(details.droppedMessages).toBe(true);
    expect(details.contentTruncated).toBe(true);
    expect(details.contentRedacted).toBe(false);
    expect(typeof details.bytes).toBe("number");
    expect((details.bytes ?? 0) <= 80 * 1024).toBe(true);
    expect(details.messages && details.messages.length > 0).toBe(true);

    const first = details.messages?.[0] as
      | {
          details?: unknown;
          usage?: unknown;
          content?: Array<{
            type?: string;
            text?: string;
            thinking?: string;
            thinkingSignature?: string;
          }>;
        }
      | undefined;
    expect(first?.details).toBeUndefined();
    expect(first?.usage).toBeUndefined();
    const textBlock = first?.content?.find((block) => block.type === "text");
    expect(typeof textBlock?.text).toBe("string");
    const thinkingBlock = first?.content?.find((block) => block.type === "thinking");
    expect(typeof thinkingBlock?.thinking).toBe("string");
    expect(thinkingBlock?.thinkingSignature).toBeUndefined();
  });

  it("sessions_history enforces a hard byte cap even when a single message is huge", async () => {
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              extra: "x".repeat(200_000),
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call4c", {
      sessionKey: "main",
      includeTools: true,
    });
    const details = result.details as {
      messages?: Array<Record<string, unknown>>;
      truncated?: boolean;
      droppedMessages?: boolean;
      contentTruncated?: boolean;
      contentRedacted?: boolean;
      bytes?: number;
    };
    expect(details.truncated).toBe(true);
    expect(details.droppedMessages).toBe(true);
    expect(details.contentTruncated).toBe(false);
    expect(details.contentRedacted).toBe(false);
    expect(typeof details.bytes).toBe("number");
    expect((details.bytes ?? 0) <= 80 * 1024).toBe(true);
    expect(details.messages).toHaveLength(1);
    expect(details.messages?.[0]?.content).toContain("[sessions_history omitted: message too large]");
  });

  it("sessions_history sets contentRedacted when sensitive data is redacted", async () => {
    callGatewayMock.mockReset();
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Use sk-1234567890abcdef1234 to authenticate with the API." }],
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call-redact-1", { sessionKey: "main" });
    const details = result.details as {
      messages?: Array<Record<string, unknown>>;
      truncated?: boolean;
      contentTruncated?: boolean;
      contentRedacted?: boolean;
    };
    expect(details.contentRedacted).toBe(true);
    expect(details.contentTruncated).toBe(false);
    expect(details.truncated).toBe(false);
    const msg = details.messages?.[0] as { content?: Array<{ type?: string; text?: string }> };
    const textBlock = msg?.content?.find((b) => b.type === "text");
    expect(typeof textBlock?.text).toBe("string");
    expect(textBlock?.text).not.toContain("sk-1234567890abcdef1234");
  });

  it("sessions_history sets both contentRedacted and contentTruncated independently", async () => {
    callGatewayMock.mockReset();
    // Long enough to trip the 100k-char text truncation (which also exceeds the
    // 80KB hard cap, so the surviving message is a placeholder — the flags are
    // what this test is about).
    const longPrefix = "safe text ".repeat(10005);
    const sensitiveText = `${longPrefix} sk-9876543210fedcba9876 end`;
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: sensitiveText }],
            },
          ],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call-redact-2", { sessionKey: "main" });
    const details = result.details as {
      truncated?: boolean;
      contentTruncated?: boolean;
      contentRedacted?: boolean;
    };
    expect(details.contentRedacted).toBe(true);
    expect(details.contentTruncated).toBe(true);
    expect(details.truncated).toBe(true);
  });

  it("sessions_history resolves sessionId inputs", async () => {
    const sessionId = "sess-group";
    const targetKey = "agent:main:discord:channel:1457165743010611293";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (request.method === "sessions.resolve") {
        return {
          key: targetKey,
        };
      }
      if (request.method === "chat.history") {
        return {
          messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
        };
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call5", { sessionKey: sessionId });
    const details = result.details as { messages?: unknown[] };
    expect(details.messages).toHaveLength(1);
    const historyCall = callGatewayMock.mock.calls.find(
      (call) => (call[0] as { method?: string }).method === "chat.history",
    );
    expect(historyCall?.[0]).toMatchObject({
      method: "chat.history",
      params: { sessionKey: targetKey },
    });
  });

  it("sessions_history errors on missing sessionId", async () => {
    const sessionId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "sessions.resolve") {
        throw new Error("No session found");
      }
      return {};
    });

    const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_history");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_history tool");
    }

    const result = await tool.execute("call6", { sessionKey: sessionId });
    const details = result.details as { status?: string; error?: string };
    expect(details.status).toBe("error");
    expect(details.error).toMatch(/Session not found|No session found/);
  });

  it("sessions_send accepts legacy timeouts without blocking or polling", async () => {
    const calls: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    const requesterKey = "agent:main:main";
    const targetKey = "agent:researcher:subagent:sessions-send-modes";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: Record<string, unknown> };
      calls.push(request);
      if (request.method === "sessions.list") {
        return { sessions: [] };
      }
      return {};
    });

    const tool = createPlayerOneTools({ agentSessionKey: requesterKey }).find(
      (candidate) => candidate.name === "oc_sessions_send",
    );
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_send tool");
    }

    const zero = await tool.execute("call5", {
      sessionKey: targetKey,
      message: "zero",
      timeoutSeconds: 0,
    });
    expect(zero.details).toMatchObject({
      status: "accepted",
      sessionKey: targetKey,
      teamChatMessages: [{ message: "zero", teamChat: { direction: "outgoing" } }],
    });
    const zeroDetails = zero.details as { runId?: string; replyId?: string };
    expect(typeof zeroDetails.runId).toBe("string");
    expect(zeroDetails.runId).toBe(zeroDetails.replyId);
    expect(zero.details).not.toHaveProperty("reply");
    expect(zero.details).not.toHaveProperty("teamChatReplyPersisted");
    expect(zero.details).not.toHaveProperty("delivery");

    const legacy = await tool.execute("call6", {
      sessionKey: targetKey,
      message: "legacy 300",
      timeoutSeconds: 300,
    });
    expect(legacy.details).toMatchObject({
      status: "accepted",
      sessionKey: targetKey,
      teamChatMessages: [{ message: "legacy 300", teamChat: { direction: "outgoing" } }],
    });
    expect(legacy.details).not.toHaveProperty("reply");
    expect(legacy.details).not.toHaveProperty("teamChatReplyPersisted");
    expect(legacy.details).not.toHaveProperty("delivery");

    // Both sends deliver through the plugin runtime session-input seam and
    // return immediately: no legacy `agent` dispatch, no `agent.wait` blocking,
    // no `chat.history` polling.
    expect(sessionInputDeliverMock).toHaveBeenCalledTimes(2);
    for (const [index, text] of [
      [0, "zero"],
      [1, "legacy 300"],
    ] as const) {
      expect(sessionInputDeliverMock.mock.calls[index]?.[0]).toMatchObject({
        sessionKey: targetKey,
        input: { kind: "user", text },
      });
    }
    expect(calls.filter((call) => call.method === "agent")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "agent.wait")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "chat.history")).toHaveLength(0);
    expect(calls.some((call) => call.method === "send")).toBe(false);
  });

  it("sessions_send resolves sessionId inputs", async () => {
    const sessionId = "sess-send";
    const targetKey = "agent:main:discord:channel:123";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (request.method === "sessions.resolve") {
        return { key: targetKey };
      }
      return {};
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "main",
      agentChannel: "discord",
    }).find((candidate) => candidate.name === "oc_sessions_send");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_send tool");
    }

    const result = await tool.execute("call7", {
      sessionKey: sessionId,
      message: "ping",
      timeoutSeconds: 0,
    });
    const details = result.details as { status?: string; sessionKey?: string };
    expect(details.status).toBe("accepted");
    // The sessionId input was resolved to the canonical key and the message was
    // delivered to that resolved session.
    expect(details.sessionKey).toBe(targetKey);
    const resolveCall = callGatewayMock.mock.calls.find(
      (call) => (call[0] as { method?: string }).method === "sessions.resolve",
    );
    expect(resolveCall).toBeDefined();
    expect(sessionInputDeliverMock).toHaveBeenCalledTimes(1);
    expect(sessionInputDeliverMock.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: targetKey,
      input: { kind: "user", text: "ping" },
    });
  });

  it("sessions_send returns the typed outgoing card immediately without polling", async () => {
    const calls: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    const requesterKey = "agent:main:main";
    const targetKey = "agent:researcher:subagent:sessions-send-correlation";
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string; params?: Record<string, unknown> };
      calls.push(request);
      if (request.method === "sessions.list") {
        return { sessions: [] };
      }
      return {};
    });

    const tool = createPlayerOneTools({
      agentSessionKey: requesterKey,
      agentChannel: "telegram",
      agentAccountId: "ops",
      agentTo: "operator-chat",
      agentThreadId: 42,
      agentGroupId: "group-1",
      agentGroupChannel: "telegram",
      agentGroupSpace: "space-1",
    }).find((candidate) => candidate.name === "oc_sessions_send");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing sessions_send tool");
    }
    const onUpdate = vi.fn();
    const result = await tool.execute(
      "call7",
      { sessionKey: targetKey, message: "return after acceptance", timeoutSeconds: 300 },
      undefined,
      onUpdate,
    );

    expect(result.details).toMatchObject({
      status: "accepted",
      teamChatMessages: [
        {
          message: "return after acceptance",
          teamChat: { direction: "outgoing" },
        },
      ],
    });
    const details = result.details as {
      runId?: string;
      replyId?: string;
      teamChatMessages?: Array<{ teamChat?: { replyId?: string } }>;
    };
    // The run id is the locally generated reply id, correlated onto the card.
    expect(typeof details.runId).toBe("string");
    expect(details.runId).toBe(details.replyId);
    expect(details.teamChatMessages?.[0]?.teamChat?.replyId).toBe(details.runId);
    expect(result.details).not.toHaveProperty("reply");
    expect(result.details).not.toHaveProperty("teamChatReplyPersisted");
    expect(JSON.stringify(result.content)).not.toContain("teamChatMessages");
    expect(onUpdate).not.toHaveBeenCalled();

    // Delivery goes through the session-input seam; the tool returns as soon
    // as the delivery is accepted, without waiting or polling.
    expect(sessionInputDeliverMock).toHaveBeenCalledTimes(1);
    expect(sessionInputDeliverMock.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: targetKey,
      input: {
        kind: "user",
        text: "return after acceptance",
        teamChat: { record: { direction: "incoming", toSessionKey: targetKey } },
      },
    });
    expect(calls.filter((call) => call.method === "agent")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "agent.wait")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "chat.history")).toHaveLength(0);
    expect(calls.some((call) => call.method === "send")).toBe(false);
    expect(JSON.stringify(calls)).not.toContain("Agent-to-agent reply step");
    expect(JSON.stringify(calls)).not.toContain("Agent-to-agent announce step");
  });

  it("subagents lists active and recent runs", async () => {
    resetSubagentRegistryForTests();
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-active",
      childSessionKey: "agent:main:subagent:active",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "investigate auth",
      cleanup: "keep",
      createdAt: now - 2 * 60_000,
      startedAt: now - 2 * 60_000,
    });
    addSubagentRunForTests({
      runId: "run-child",
      childSessionKey: "agent:main:subagent:active:subagent:child",
      requesterSessionKey: "agent:main:subagent:active",
      requesterDisplayKey: "subagent:active",
      task: "child worker",
      cleanup: "keep",
      createdAt: now - 60_000,
      startedAt: now - 60_000,
    });
    addSubagentRunForTests({
      runId: "run-recent",
      childSessionKey: "agent:main:subagent:recent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "summarize findings",
      cleanup: "keep",
      createdAt: now - 15 * 60_000,
      startedAt: now - 14 * 60_000,
      endedAt: now - 5 * 60_000,
      outcome: { status: "ok" },
    });
    addSubagentRunForTests({
      runId: "run-old",
      childSessionKey: "agent:main:subagent:old",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "old completed run",
      cleanup: "keep",
      createdAt: now - 90 * 60_000,
      startedAt: now - 89 * 60_000,
      endedAt: now - 80 * 60_000,
      outcome: { status: "ok" },
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-list", { action: "list" });
    const details = result.details as {
      status?: string;
      active?: Array<{ runId?: string; childSessions?: string[] }>;
      recent?: unknown[];
      text?: string;
    };
    expect(details.status).toBe("ok");
    expect(details.active).toHaveLength(1);
    expect(details.active?.[0]).toMatchObject({
      runId: "run-active",
      childSessions: ["agent:main:subagent:active:subagent:child"],
    });
    expect(details.recent).toHaveLength(1);
    expect(details.text).toContain("active subagents:");
    expect(details.text).toContain("recent (last 30m):");
  });

  it("subagents list shows a halted run as stopped, the sessions list's word, and a failed run as failed", async () => {
    // A halt ends the run with an error outcome (`markSubagentRunTerminated`),
    // which the list printed as "failed" until 2026-11-17.
    resetSubagentRegistryForTests();
    const now = Date.now();
    const ended = {
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      cleanup: "keep" as const,
      createdAt: now - 10 * 60_000,
      startedAt: now - 10 * 60_000,
      endedAt: now - 60_000,
    };
    addSubagentRunForTests({
      ...ended,
      runId: "run-halted",
      childSessionKey: "agent:main:subagent:halted",
      task: "halted work",
      outcome: { status: "error", error: "killed" },
      endedReason: "subagent-killed",
    });
    addSubagentRunForTests({
      ...ended,
      runId: "run-failed",
      childSessionKey: "agent:main:subagent:failed",
      task: "failed work",
      outcome: { status: "error", error: "provider down" },
      endedReason: "subagent-error",
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-list-halted", { action: "list" });
    const recent = (result.details as { recent?: Array<{ runId?: string; status?: string }> }).recent ?? [];

    expect(Object.fromEntries(recent.map((run) => [run.runId, run.status]))).toEqual({
      "run-halted": "stopped",
      "run-failed": "failed",
    });
  });

  it("subagents list keeps ended orchestrators active while descendants are pending", async () => {
    resetSubagentRegistryForTests();
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-orchestrator-ended",
      childSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "orchestrate child workers",
      cleanup: "keep",
      createdAt: now - 5 * 60_000,
      startedAt: now - 5 * 60_000,
      endedAt: now - 4 * 60_000,
      outcome: { status: "ok" },
    });
    addSubagentRunForTests({
      runId: "run-orchestrator-child-active",
      childSessionKey: "agent:main:subagent:orchestrator-ended:subagent:child",
      requesterSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterDisplayKey: "subagent:orchestrator-ended",
      task: "child worker still running",
      cleanup: "keep",
      createdAt: now - 60_000,
      startedAt: now - 60_000,
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-list-orchestrator", { action: "list" });
    const details = result.details as {
      status?: string;
      active?: Array<{ runId?: string; status?: string; pendingDescendants?: number }>;
      recent?: Array<{ runId?: string }>;
      text?: string;
    };

    expect(details.status).toBe("ok");
    expect(details.active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: "run-orchestrator-ended",
          status: "active (waiting on 1 child)",
          pendingDescendants: 1,
        }),
      ]),
    );
    expect(details.recent?.find((entry) => entry.runId === "run-orchestrator-ended")).toBeFalsy();
    expect(details.text).toContain("active (waiting on 1 child)");
  });

  it("subagents list usage separates io tokens from prompt/cache", async () => {
    resetSubagentRegistryForTests();
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-usage-active",
      childSessionKey: "agent:main:subagent:usage-active",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "wait and check weather",
      cleanup: "keep",
      createdAt: now - 2 * 60_000,
      startedAt: now - 2 * 60_000,
    });

    const loadSessionStoreSpy = vi.spyOn(sessionsModule, "getSessionEntry").mockImplementation(
      (_storePath: string, key: string) =>
        (
          ({
            "agent:main:subagent:usage-active": {
              sessionId: "session-usage-active",
              updatedAt: now,
              modelProvider: "anthropic",
              model: "claude-opus-4-6",
              inputTokens: 12,
              outputTokens: 1000,
              totalTokens: 197000,
            },
          }) as Record<string, unknown>
        )[key] as never,
    );

    try {
      const tool = createPlayerOneTools({
        agentSessionKey: "agent:main:main",
      }).find((candidate) => candidate.name === "oc_subagents");
      expect(tool).toBeDefined();
      if (!tool) {
        throw new Error("missing subagents tool");
      }

      const result = await tool.execute("call-subagents-list-usage", { action: "list" });
      const details = result.details as {
        status?: string;
        text?: string;
      };
      expect(details.status).toBe("ok");
      expect(details.text).toMatch(/tokens 1(\.0)?k \(in 12 \/ out 1(\.0)?k\)/);
      expect(details.text).toContain("prompt/cache 197k");
      expect(details.text).not.toContain("1.0k io");
    } finally {
      loadSessionStoreSpy.mockRestore();
    }
  });

  it("subagents steer sends guidance to a running run", async () => {
    resetSubagentRegistryForTests();
    callGatewayMock.mockImplementation(async (opts: unknown) => {
      const request = opts as { method?: string };
      if (request.method === "agent") {
        return { runId: "run-steer-1" };
      }
      return {};
    });
    addSubagentRunForTests({
      runId: "run-steer",
      childSessionKey: "agent:main:subagent:steer",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "prepare release notes",
      cleanup: "keep",
      createdAt: Date.now() - 60_000,
      startedAt: Date.now() - 60_000,
    });

    const loadSessionStoreSpy = vi.spyOn(sessionsModule, "getSessionEntry").mockImplementation(
      (_storePath: string, key: string) =>
        (
          ({
            "agent:main:subagent:steer": {
              sessionId: "child-session-steer",
              updatedAt: Date.now(),
            },
          }) as Record<string, unknown>
        )[key] as never,
    );

    try {
      const tool = createPlayerOneTools({
        agentSessionKey: "agent:main:main",
      }).find((candidate) => candidate.name === "oc_subagents");
      expect(tool).toBeDefined();
      if (!tool) {
        throw new Error("missing subagents tool");
      }

      const result = await tool.execute("call-subagents-steer", {
        action: "steer",
        target: "1",
        message: "skip changelog and focus on tests",
      });
      const details = result.details as { status?: string; runId?: string; text?: string };
      expect(details.status).toBe("accepted");
      expect(details.runId).toBe("run-steer-1");
      expect(details.text).toContain("steered");
      const steerWaitIndex = callGatewayMock.mock.calls.findIndex(
        (call) =>
          (call[0] as { method?: string; params?: { runId?: string } }).method === "agent.wait" &&
          (call[0] as { method?: string; params?: { runId?: string } }).params?.runId === "run-steer",
      );
      expect(steerWaitIndex).toBeGreaterThanOrEqual(0);
      const steerRunIndex = callGatewayMock.mock.calls.findIndex(
        (call) => (call[0] as { method?: string }).method === "agent",
      );
      expect(steerRunIndex).toBeGreaterThan(steerWaitIndex);
      expect(callGatewayMock.mock.calls[steerWaitIndex]?.[0]).toMatchObject({
        method: "agent.wait",
        params: { runId: "run-steer", timeoutMs: 5_000 },
        timeoutMs: 7_000,
      });
      expect(callGatewayMock.mock.calls[steerRunIndex]?.[0]).toMatchObject({
        method: "agent",
        params: {
          lane: "subagent",
          sessionKey: "agent:main:subagent:steer",
          sessionId: "child-session-steer",
          timeout: 0,
        },
      });

      const trackedRuns = listSubagentRunsForRequester("agent:main:main");
      expect(trackedRuns).toHaveLength(1);
      expect(trackedRuns[0].runId).toBe("run-steer-1");
      expect(trackedRuns[0].endedAt).toBeUndefined();
    } finally {
      loadSessionStoreSpy.mockRestore();
    }
  });

  it("subagents numeric targets follow active-first list ordering", async () => {
    resetSubagentRegistryForTests();
    addSubagentRunForTests({
      runId: "run-active",
      childSessionKey: "agent:main:subagent:active",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "active task",
      cleanup: "keep",
      createdAt: Date.now() - 120_000,
      startedAt: Date.now() - 120_000,
    });
    addSubagentRunForTests({
      runId: "run-recent",
      childSessionKey: "agent:main:subagent:recent",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "recent task",
      cleanup: "keep",
      createdAt: Date.now() - 30_000,
      startedAt: Date.now() - 30_000,
      endedAt: Date.now() - 10_000,
      outcome: { status: "ok" },
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-kill-order", {
      action: "kill",
      target: "1",
    });
    const details = result.details as { status?: string; runId?: string; text?: string };
    expect(details.status).toBe("ok");
    expect(details.runId).toBe("run-active");
    expect(details.text).toContain("killed");
  });

  it("subagents numeric targets treat ended orchestrators waiting on children as active", async () => {
    resetSubagentRegistryForTests();
    const now = Date.now();
    addSubagentRunForTests({
      runId: "run-orchestrator-ended",
      childSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "orchestrator",
      cleanup: "keep",
      createdAt: now - 90_000,
      startedAt: now - 90_000,
      endedAt: now - 60_000,
      outcome: { status: "ok" },
    });
    addSubagentRunForTests({
      runId: "run-leaf-active",
      childSessionKey: "agent:main:subagent:orchestrator-ended:subagent:leaf",
      requesterSessionKey: "agent:main:subagent:orchestrator-ended",
      requesterDisplayKey: "subagent:orchestrator-ended",
      task: "leaf",
      cleanup: "keep",
      createdAt: now - 30_000,
      startedAt: now - 30_000,
    });
    addSubagentRunForTests({
      runId: "run-running",
      childSessionKey: "agent:main:subagent:running",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "running",
      cleanup: "keep",
      createdAt: now - 20_000,
      startedAt: now - 20_000,
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const list = await tool.execute("call-subagents-list-order-waiting", {
      action: "list",
    });
    const listDetails = list.details as {
      active?: Array<{ runId?: string; status?: string }>;
    };
    expect(listDetails.active).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: "run-orchestrator-ended",
          status: "active (waiting on 1 child)",
        }),
      ]),
    );

    const result = await tool.execute("call-subagents-kill-order-waiting", {
      action: "kill",
      target: "1",
    });
    const details = result.details as { status?: string; runId?: string };
    expect(details.status).toBe("ok");
    expect(details.runId).toBe("run-running");
  });

  it("subagents kill stops a running run", async () => {
    resetSubagentRegistryForTests();
    addSubagentRunForTests({
      runId: "run-kill",
      childSessionKey: "agent:main:subagent:kill",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "long running task",
      cleanup: "keep",
      createdAt: Date.now() - 60_000,
      startedAt: Date.now() - 60_000,
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-kill", {
      action: "kill",
      target: "1",
    });
    const details = result.details as { status?: string; text?: string };
    expect(details.status).toBe("ok");
    expect(details.text).toContain("killed");
  });

  it("subagents kill-all cascades through ended parents to active descendants", async () => {
    resetSubagentRegistryForTests();
    const now = Date.now();
    const endedParentKey = "agent:main:subagent:parent-ended";
    const activeChildKey = "agent:main:subagent:parent-ended:subagent:worker";
    addSubagentRunForTests({
      runId: "run-parent-ended",
      childSessionKey: endedParentKey,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "orchestrator",
      cleanup: "keep",
      createdAt: now - 120_000,
      startedAt: now - 120_000,
      endedAt: now - 60_000,
      outcome: { status: "ok" },
    });
    addSubagentRunForTests({
      runId: "run-worker-active",
      childSessionKey: activeChildKey,
      requesterSessionKey: endedParentKey,
      requesterDisplayKey: endedParentKey,
      task: "leaf worker",
      cleanup: "keep",
      createdAt: now - 30_000,
      startedAt: now - 30_000,
    });

    const tool = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
    }).find((candidate) => candidate.name === "oc_subagents");
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error("missing subagents tool");
    }

    const result = await tool.execute("call-subagents-kill-all-cascade-ended", {
      action: "kill",
      target: "all",
    });
    const details = result.details as { status?: string; killed?: number; text?: string };
    expect(details.status).toBe("ok");
    expect(details.killed).toBe(1);
    expect(details.text).toContain("killed 1 subagent");

    const descendants = listSubagentRunsForRequester(endedParentKey);
    const worker = descendants.find((entry) => entry.runId === "run-worker-active");
    expect(worker?.endedAt).toBeTypeOf("number");
  });
});
