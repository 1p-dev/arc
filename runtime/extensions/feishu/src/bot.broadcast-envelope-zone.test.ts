/**
 * A Feishu broadcast group dispatches one inbound message to several agents,
 * and each recipient reads the message envelope: its timestamps, the pending
 * group history and a topic's thread history (#782). The zone those times are
 * printed in follows one rule, `operatorTimeZoneForTurn`, for the route that
 * reads them: the operator's zone for their own agents, UTC for a sandboxed
 * agent. The envelope used to be formatted once, for the primary route, so a
 * sandboxed agent in a group whose primary is the operator's agent read the
 * operator's zone.
 *
 * The real envelope formatter and the real rule run here; only the rule's two
 * inputs are stubbed (which agent is sandboxed, and that no chat is hosted for
 * another instance). The card's zone (Pacific/Auckland), the host's
 * (America/Chicago) and UTC all differ, so no case passes by printing the
 * wrong one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "sandboxed",
}));
vi.mock("../../../src/a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

const { mockCreateFeishuReplyDispatcher, mockGetMessageFeishu, mockListFeishuThreadMessages, mockCreateFeishuClient } =
  vi.hoisted(() => ({
    mockCreateFeishuReplyDispatcher: vi.fn(() => ({
      dispatcher: {
        sendToolResult: () => false,
        sendBlockReply: () => false,
        sendFinalReply: () => false,
        waitForIdle: async () => {},
        getQueuedCounts: () => ({ tool: 0, block: 0, final: 0 }),
        markComplete: () => {},
      },
      replyOptions: {},
      markDispatchIdle: () => {},
    })),
    mockGetMessageFeishu: vi.fn(),
    mockListFeishuThreadMessages: vi.fn(),
    mockCreateFeishuClient: vi.fn(() => ({
      contact: { user: { get: async () => ({ data: { user: { name: "Sender" } } }) } },
    })),
  }));

vi.mock("./reply-dispatcher.js", () => ({ createFeishuReplyDispatcher: mockCreateFeishuReplyDispatcher }));
vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  getMessageFeishu: mockGetMessageFeishu,
  listFeishuThreadMessages: mockListFeishuThreadMessages,
}));
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createFeishuClient: mockCreateFeishuClient,
}));

import { formatAgentEnvelope, resolveEnvelopeFormatOptions } from "../../../src/auto-reply/envelope.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../../../src/infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests } from "../../../src/infra/operator-time-zone.js";
import { createRuntimeEnv } from "../../../test/helpers/extensions/runtime-env.js";
import type { ClawdbotConfig, PluginRuntime } from "../runtime-api.js";
import { handleFeishuMessage, type FeishuMessageEvent } from "./bot.js";
import { setFeishuRuntime } from "./runtime.js";

// 2025-01-02T03:04:00Z: Thu 16:04 in Auckland (GMT+13), Wed 21:04 in Chicago.
const TS = Date.UTC(2025, 0, 2, 3, 4);
const AUCKLAND_NOW = "Thu 2025-01-02 16:04 GMT+13";
const UTC_NOW = "Thu 2025-01-02T03:04Z";
const AUCKLAND_EARLIER = "Thu 2025-01-02 16:03 GMT+13";
const UTC_EARLIER = "Thu 2025-01-02T03:03Z";
const AUCKLAND_ZONE = /GMT\+13/;
const CHICAGO = /2025-01-01 21:0|CST/;

const GROUP = "oc-zone-group";
const inbound: Array<Record<string, unknown>> = [];
let messageSeq = 0;
const previousTz = process.env.TZ;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TS);
  process.env.TZ = "America/Chicago";
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
  registerOperatorCardFacts(() => ({ timezone: "Pacific/Auckland" }));
  inbound.length = 0;
  mockGetMessageFeishu.mockReset().mockResolvedValue(null);
  mockListFeishuThreadMessages.mockReset().mockResolvedValue([]);

  setFeishuRuntime({
    system: { enqueueSystemEvent: vi.fn() },
    channel: {
      routing: {
        resolveAgentRoute: () => ({
          agentId: "main",
          channel: "feishu",
          accountId: "default",
          sessionKey: `agent:main:feishu:group:${GROUP}`,
          mainSessionKey: "agent:main:main",
          matchedBy: "default",
        }),
      },
      session: {
        resolveStorePath: () => "/tmp/feishu-zone-sessions.json",
        readSessionUpdatedAt: () => undefined,
      },
      reply: {
        resolveEnvelopeFormatOptions,
        formatAgentEnvelope,
        finalizeInboundContext: (ctx: Record<string, unknown>) => {
          inbound.push(ctx);
          return ctx;
        },
        dispatchReplyFromConfig: async () => ({ queuedFinal: false, counts: { final: 0 } }),
        withReplyDispatcher: async ({ run }: { run: () => Promise<unknown> }) => await run(),
      },
      commands: {
        shouldComputeCommandAuthorized: () => false,
        resolveCommandAuthorizedFromAuthorizers: () => false,
      },
      media: { saveMediaBuffer: vi.fn() },
      pairing: {
        readAllowFromStore: async () => [],
        upsertPairingRequest: async () => ({ code: "ABCDEFGH", created: false }),
        buildPairingReply: () => "Pairing response",
      },
    },
    media: { detectMime: async () => "application/octet-stream" },
  } as unknown as PluginRuntime);
});

afterEach(() => {
  vi.useRealTimers();
  resetOperatorCardFactsForTests();
  resetOperatorTimeZoneForTests();
  if (previousTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = previousTz;
  }
});

function groupConfig(extra: Record<string, unknown> = {}): ClawdbotConfig {
  return {
    broadcast: { [GROUP]: ["main", "sandboxed"] },
    agents: { list: [{ id: "main" }, { id: "sandboxed" }] },
    channels: { feishu: { groups: { [GROUP]: { requireMention: false, ...extra } } } },
  } as unknown as ClawdbotConfig;
}

function groupMessage(extra: Partial<FeishuMessageEvent["message"]> = {}): FeishuMessageEvent {
  messageSeq += 1;
  return {
    sender: { sender_id: { open_id: "ou-sender" } },
    message: {
      message_id: `msg-zone-${process.pid}-${messageSeq}-${Math.random().toString(36).slice(2)}`,
      chat_id: GROUP,
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "hello team" }),
      ...extra,
    },
  };
}

function inboundFor(agentId: string): Record<string, unknown> {
  const ctx = inbound.find((entry) => entry.SessionKey === `agent:${agentId}:feishu:group:${GROUP}`);
  if (!ctx) {
    throw new Error(`no inbound context for ${agentId}; got ${inbound.map((entry) => entry.SessionKey).join(", ")}`);
  }
  return ctx;
}

describe("a Feishu broadcast group with the operator's agent and a sandboxed agent", () => {
  it("gives each recipient the envelope and group history in its own route's zone", async () => {
    const chatHistories = new Map([[GROUP, [{ sender: "ou-earlier", body: "earlier note", timestamp: TS - 60_000 }]]]);

    await handleFeishuMessage({
      cfg: groupConfig(),
      event: groupMessage(),
      runtime: createRuntimeEnv(),
      chatHistories,
    });

    const operators = String(inboundFor("main").Body);
    expect(operators).toContain(`${GROUP}:ou-sender ${AUCKLAND_NOW}]`);
    expect(operators).toContain(`${GROUP}:ou-earlier ${AUCKLAND_EARLIER}]`);
    expect(operators).not.toMatch(CHICAGO);

    const sandboxed = String(inboundFor("sandboxed").Body);
    expect(sandboxed).toContain(`${GROUP}:ou-sender ${UTC_NOW}]`);
    expect(sandboxed).toContain(`${GROUP}:ou-earlier ${UTC_EARLIER}]`);
    expect(sandboxed).not.toMatch(AUCKLAND_ZONE);
    expect(sandboxed).not.toMatch(CHICAGO);
  });

  it("gives each recipient a topic's thread history in its own route's zone", async () => {
    mockGetMessageFeishu.mockResolvedValue({ messageId: "om-root", content: "topic starter", threadId: "omt-1" });
    mockListFeishuThreadMessages.mockResolvedValue([
      {
        messageId: "om-1",
        senderId: "ou-earlier",
        senderType: "user",
        content: "in the thread",
        createTime: TS - 60_000,
      },
    ]);

    await handleFeishuMessage({
      cfg: groupConfig({ groupSessionScope: "group_topic" }),
      event: groupMessage({ root_id: "om-root", thread_id: "omt-1" }),
      runtime: createRuntimeEnv(),
    });

    const topicKey = (agentId: string) =>
      inbound.find((entry) => String(entry.SessionKey).startsWith(`agent:${agentId}:`));
    const operators = String(topicKey("main")?.ThreadHistoryBody);
    const sandboxed = String(topicKey("sandboxed")?.ThreadHistoryBody);
    expect(operators).toContain(AUCKLAND_EARLIER);
    expect(sandboxed).toContain(UTC_EARLIER);
    expect(sandboxed).not.toMatch(AUCKLAND_ZONE);
  });
});
