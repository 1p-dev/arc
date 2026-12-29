import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import type { SessionEntry } from "../../config/sessions.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  agentCommand,
  embeddedRunMock,
  removeSessionStoreFixtures,
  setTestPluginRegistry,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

/**
 * Where the answer to a helper's result goes: an answer for a web chat stays in the chat, and an answer for a chat on
 * a channel, or bound to one, goes out there. The announce, the `agent` method and its route resolution are the real
 * ones; only the socket between them and the run itself are doubled, so a test reads the route the run was given.
 */

// Loaded after the test helpers, whose module mocks have to be registered first: a static import that sorts above them
// gives the session lookup the real config, and it then finds none of the chats seeded here.
const gatewayCall = await import("../call.js");
const { sanitizeChatHistoryMessages } = await import("../chat-history-policy.js");
const { agentHandlers } = await import("./agent.js");
const { runSubagentAnnounceFlow } = await import("../../agents/subagent-announce.js");
const { resetAnnounceQueuesForTests } = await import("../../agents/subagent-announce-queue.js");
const { listSubagentRunsForRequester, registerSubagentRun, releaseSubagentRun, resetSubagentRegistryForTests } =
  await import("../../agents/subagent-registry.js");
const { reactivateCompletedSubagentSession } = await import("../session-subagent-reactivation.js");
const { emitAgentEvent } = await import("../../infra/agent-events.js");

const WEB_CHAT = "agent:main:aa:web-chat";
const CHANNEL_CHAT = "agent:main:telegram:work:direct:chat-42";
const RESULT = "the helper's findings";
const CHANNEL_ROUTE = { channel: "telegram", accountId: "work", to: "chat-42", threadId: "7" };

type GatewayCall = { method: string; params?: unknown; expectFinal?: boolean };

const callGatewaySpy = vi.spyOn(gatewayCall, "callGateway");

let storeDir: string;
let context: GatewayRequestContext;
let runs = 0;

function channelPlugin(id: ChannelPlugin["id"]): ChannelPlugin {
  return {
    ...createChannelTestPluginBase({ id, config: { resolveDefaultTo: () => `${id}-default` } }),
    outbound: {
      deliveryMode: "direct",
      sendText: async () => ({ channel: id, messageId: "sent" }),
      sendMedia: async () => ({ channel: id, messageId: "sent" }),
    },
  };
}

function configureChannels(ids: ReadonlyArray<ChannelPlugin["id"]>) {
  setTestPluginRegistry(
    createTestRegistry(ids.map((id) => ({ pluginId: id, plugin: channelPlugin(id), source: "test" }))),
  );
}

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** The runtime's own connection: answers with the first response, or with the final one when the caller waits for it. */
async function callAgentMethod(call: GatewayCall): Promise<unknown> {
  // As over a socket: a turn of the event loop, and the params as JSON.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return await new Promise<unknown>((resolve, reject) => {
    const respond: RespondFn = (ok, payload, error) => {
      if (!ok) {
        reject(
          Object.assign(new Error(error?.message ?? "refused"), { gatewayCode: error?.code, details: error?.details }),
        );
        return;
      }
      if (!call.expectFinal || (payload as { status?: string } | undefined)?.status !== "accepted") {
        resolve(payload);
      }
    };
    const request = {
      params: JSON.parse(JSON.stringify(call.params)) as Record<string, unknown>,
      respond,
      context,
      client: { connect: { scopes: ["operator.write"] }, internal: { allowMessageOrigin: true } },
      isWebchatConnect: () => false,
      req: { type: "req", id: "announce", method: "agent" },
    } as unknown as GatewayRequestHandlerOptions;
    Promise.resolve(agentHandlers.agent(request)).catch(reject);
  });
}

async function seedChat(sessionKey: string, entry: Partial<SessionEntry>, busy: boolean) {
  const sessionId = `session-${runs}`;
  await writeSessionStore({
    entries: { [sessionKey]: { sessionId, updatedAt: Date.now(), queueMode: "collect", ...entry } },
  });
  if (busy) {
    embeddedRunMock.activeIds.add(sessionId);
  }
}

async function announce(
  requesterSessionKey: string,
  options: Pick<Parameters<typeof runSubagentAnnounceFlow>[0], "requesterOrigin" | "expectsCompletionMessage"> & {
    childSessionKey?: string;
  } = {},
) {
  return await runSubagentAnnounceFlow({
    childSessionKey: "agent:main:subagent:helper",
    childRunId: `helper-run-${runs}`,
    requesterSessionKey,
    requesterDisplayKey: requesterSessionKey,
    task: "look something up",
    timeoutMs: 1_000,
    cleanup: "keep",
    roundOneReply: RESULT,
    waitForCompletion: false,
    outcome: { status: "ok" },
    ...options,
  });
}

/** The one run the result started, once nothing more is on its way. */
async function onlyRun(): Promise<Record<string, unknown>> {
  await vi.waitFor(() => expect(agentCommand).toHaveBeenCalled(), { timeout: 5_000 });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(agentCommand).toHaveBeenCalledTimes(1);
  const run = (agentCommand.mock.calls as unknown[][])[0]?.[0] as Record<string, unknown>;
  expect(run.message).toContain(RESULT);
  return run;
}

function expectStaysInChat(run: Record<string, unknown>) {
  expect(run).toMatchObject({ sessionKey: WEB_CHAT, deliver: false, channel: "webchat", messageChannel: "webchat" });
  expect(run.to).toBeUndefined();
}

beforeEach(async () => {
  runs += 1;
  storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-announce-route-"));
  testState.sessionStorePath = path.join(storeDir, "sessions.json");
  testState.bindingsConfig = undefined;
  context = createContext();
  agentCommand.mockReset().mockResolvedValue({ payloads: [{ text: "ok" }] });
  callGatewaySpy
    .mockReset()
    .mockImplementation(async (call: GatewayCall) => (call.method === "agent" ? await callAgentMethod(call) : {}));
});

afterEach(async () => {
  resetAnnounceQueuesForTests();
  embeddedRunMock.activeIds.clear();
  testState.bindingsConfig = undefined;
  testState.sessionStorePath = undefined;
  await removeSessionStoreFixtures([storeDir]);
});

describe("an answer for a web chat stays in the chat", () => {
  for (const [configured, channels] of [
    ["one channel configured", ["telegram"]],
    ["two channels configured", ["telegram", "discord"]],
  ] as const) {
    it(`queued behind a busy chat, ${configured}: the result arrives once`, async () => {
      configureChannels(channels);
      await seedChat(WEB_CHAT, {}, true);

      expect(await announce(WEB_CHAT, { requesterOrigin: { channel: "webchat" } })).toBe(true);

      expectStaysInChat(await onlyRun());
    });

    for (const expectsCompletionMessage of [true, false]) {
      it(`sent directly, ${configured}, expectsCompletionMessage ${expectsCompletionMessage}`, async () => {
        configureChannels(channels);
        await seedChat(WEB_CHAT, {}, false);

        expect(await announce(WEB_CHAT, { requesterOrigin: { channel: "webchat" }, expectsCompletionMessage })).toBe(
          true,
        );

        expectStaysInChat(await onlyRun());
      });
    }
  }

  it("when the chat has the web chat recorded as its last channel", async () => {
    configureChannels(["telegram", "discord"]);
    await seedChat(WEB_CHAT, { lastChannel: "webchat", lastAccountId: "default" }, true);

    expect(await announce(WEB_CHAT)).toBe(true);

    expectStaysInChat(await onlyRun());
  });
});

describe("an answer for a chat on a channel goes out there", () => {
  const lastRoute = { lastChannel: "telegram", lastAccountId: "work", lastTo: "chat-42", lastThreadId: "7" } as const;

  it("queued behind a busy chat, with its account, recipient and thread", async () => {
    configureChannels(["telegram", "discord"]);
    await seedChat(CHANNEL_CHAT, lastRoute, true);

    expect(await announce(CHANNEL_CHAT)).toBe(true);

    expect(await onlyRun()).toMatchObject({ sessionKey: CHANNEL_CHAT, deliver: true, ...CHANNEL_ROUTE });
  });

  for (const expectsCompletionMessage of [true, false]) {
    it(`sent directly with the same route, expectsCompletionMessage ${expectsCompletionMessage}`, async () => {
      configureChannels(["telegram", "discord"]);
      await seedChat(CHANNEL_CHAT, lastRoute, false);

      expect(await announce(CHANNEL_CHAT, { expectsCompletionMessage })).toBe(true);

      expect(await onlyRun()).toMatchObject({ sessionKey: CHANNEL_CHAT, deliver: true, ...CHANNEL_ROUTE });
    });
  }

  it("to the chat's last recipient when the announce names only the channel", async () => {
    configureChannels(["telegram", "discord"]);
    await seedChat(CHANNEL_CHAT, lastRoute, true);

    expect(await announce(CHANNEL_CHAT, { requesterOrigin: { channel: "telegram" } })).toBe(true);

    expect(await onlyRun()).toMatchObject({ deliver: true, ...CHANNEL_ROUTE });
  });
});

describe("an answer for a web chat bound to a channel goes to the bound destination", () => {
  for (const [how, busy] of [
    ["queued behind a busy chat", true],
    ["sent directly", false],
  ] as const) {
    it(how, async () => {
      configureChannels(["telegram", "discord"]);
      testState.bindingsConfig = [{ type: "delivery", sessionKey: WEB_CHAT, destination: CHANNEL_ROUTE }];
      await seedChat(WEB_CHAT, {}, busy);

      expect(await announce(WEB_CHAT, { requesterOrigin: { channel: "webchat" } })).toBe(true);

      expect(await onlyRun()).toMatchObject({ sessionKey: WEB_CHAT, deliver: true, ...CHANNEL_ROUTE });
    });
  }
});

describe("a helper's turn that ends with NO_REPLY", () => {
  const HELPER_CHAT = "agent:main:subagent:helper";
  const STARTED_AT = 2_000;
  const reply = (text: string, timestamp: number, stopReason = "stop") => ({
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    stopReason,
    timestamp,
    playerOneTurnStart: "this-turn",
  });

  const runOf = (runId: string) => listSubagentRunsForRequester(WEB_CHAT).find((run) => run.runId === runId);
  const lifecycle = (runId: string, data: Record<string, unknown>) =>
    emitAgentEvent({ runId, stream: "lifecycle", data });

  function registerRun(childSessionKey: string, requesterSessionKey: string): string {
    const runId = `run-${runs}-of-${childSessionKey}`;
    registerSubagentRun({
      runId,
      childSessionKey,
      requesterSessionKey,
      requesterDisplayKey: requesterSessionKey,
      task: "look something up",
      cleanup: "keep",
      expectsCompletionMessage: false,
    });
    return runId;
  }

  afterEach(() => resetSubagentRegistryForTests({ persist: false }));

  /** The helper reported in an earlier turn; `turn` is what it wrote in the one that has just ended. */
  async function seedHelper(turn: ReturnType<typeof reply>[]) {
    configureChannels(["telegram"]);
    const messages = [
      { ...reply("the earlier report", 1_000), playerOneTurnStart: "earlier-turn" },
      { role: "user", content: "noted", timestamp: 1_500 },
      ...turn,
    ];
    const sessionId = `helper-${runs}`;
    const sessionFile = path.join(storeDir, `${sessionId}.jsonl`);
    const at = new Date().toISOString();
    const rows = messages.map((message, index) => ({
      type: "message",
      id: `m${index}`,
      parentId: index > 0 ? `m${index - 1}` : null,
      timestamp: at,
      message,
    }));
    const header = { type: "session", version: 3, id: sessionId, timestamp: at, cwd: storeDir };
    await fs.writeFile(sessionFile, [header, ...rows].map((row) => `${JSON.stringify(row)}\n`).join(""));
    await writeSessionStore({
      entries: {
        [WEB_CHAT]: { sessionId: `session-${runs}`, updatedAt: Date.now() },
        [HELPER_CHAT]: { sessionId, sessionFile, updatedAt: Date.now() },
      },
    });
    callGatewaySpy.mockImplementation(async (call: GatewayCall) => {
      if (call.method === "chat.history") {
        return { messages: sanitizeChatHistoryMessages(messages) };
      }
      return call.method === "agent" ? await callAgentMethod(call) : {};
    });
  }

  async function helperEndsWith(turn: ReturnType<typeof reply>[]) {
    await seedHelper(turn);
    return await runSubagentAnnounceFlow({
      childSessionKey: HELPER_CHAT,
      childRunId: `helper-run-${runs}`,
      requesterSessionKey: WEB_CHAT,
      requesterDisplayKey: WEB_CHAT,
      task: "look something up",
      timeoutMs: 1_000,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: STARTED_AT,
      outcome: { status: "ok" },
    });
  }

  it("sends nothing, and not the reply of an earlier turn", async () => {
    expect(await helperEndsWith([reply("NO_REPLY", 2_500)])).toBe(true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it("still sends the report the same turn finished before it", async () => {
    expect(await helperEndsWith([reply(RESULT, 2_500), reply("NO_REPLY", 2_600)])).toBe(true);
    await onlyRun();
  });

  it("still sends the report when a retry after it moved the run's start", async () => {
    await seedHelper([reply(RESULT, 2_500), reply("", 2_600, "error"), reply("NO_REPLY", 2_800)]);
    const runId = registerRun(HELPER_CHAT, WEB_CHAT);
    lifecycle(runId, { phase: "start", startedAt: STARTED_AT });
    lifecycle(runId, { phase: "attempt_error", error: "overloaded", endedAt: 2_600 });
    lifecycle(runId, { phase: "start", startedAt: 2_700 });
    lifecycle(runId, { phase: "end", endedAt: Date.now() });
    await onlyRun();
  });

  /** The helper reports, then a message starts a new turn of it, which has nothing to add. */
  async function reportsThenIsWoken(firstAnnounceIsOver: (runId: string) => Promise<void>) {
    const report = reply(RESULT, 2_500);
    await seedHelper([report]);
    const runId = registerRun(HELPER_CHAT, WEB_CHAT);
    lifecycle(runId, { phase: "start", startedAt: STARTED_AT });
    lifecycle(runId, { phase: "end", endedAt: Date.now() });
    await firstAnnounceIsOver(runId);

    await seedHelper([report, { ...reply("NO_REPLY", 3_100), playerOneTurnStart: "next-turn" }]);
    const nextRunId = `${runId}-next`;
    expect(reactivateCompletedSubagentSession({ sessionKey: HELPER_CHAT, runId: nextRunId })).toBe(true);
    lifecycle(nextRunId, { phase: "start", startedAt: 3_000 });
    lifecycle(nextRunId, { phase: "end", endedAt: Date.now() });
    await vi.waitFor(() => expect(runOf(nextRunId)?.cleanupCompletedAt).toBeTypeOf("number"), { timeout: 5_000 });
  }

  it("sends a report that waited for a helper below, once", async () => {
    const below = registerRun(`${HELPER_CHAT}:subagent:below`, HELPER_CHAT);
    await reportsThenIsWoken(async (runId) => {
      await vi.waitFor(() => expect(runOf(runId)?.announceRetryCount).toBe(1), { timeout: 5_000 });
      expect(agentCommand).not.toHaveBeenCalled();
      releaseSubagentRun(below);
    });
    await onlyRun();
  });

  it("does not send a report again that has arrived", async () => {
    await reportsThenIsWoken(async (runId) => {
      await vi.waitFor(() => expect(runOf(runId)?.cleanupCompletedAt).toBeTypeOf("number"), { timeout: 5_000 });
      await onlyRun();
    });
    await onlyRun();
  });

  it("control: a turn that ends with a reply sends that reply", async () => {
    expect(await helperEndsWith([reply(RESULT, 2_500)])).toBe(true);
    await onlyRun();
  });
});

describe("a queued result the gateway does not take", () => {
  const HELPER_CHAT = "agent:main:subagent:helper";

  async function seedBusyChat(sessionKey: string, entry: Partial<SessionEntry> = {}) {
    const sessionId = `session-${runs}`;
    const sessionFile = path.join(storeDir, `${sessionId}.jsonl`);
    const header = { type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: storeDir };
    await fs.writeFile(sessionFile, `${JSON.stringify(header)}\n`);
    await writeSessionStore({
      entries: {
        [sessionKey]: { sessionId, sessionFile, updatedAt: Date.now(), queueMode: "collect", ...entry },
        [HELPER_CHAT]: { sessionId: `helper-${runs}`, updatedAt: Date.now() },
      },
    });
    embeddedRunMock.activeIds.add(sessionId);
    return async () => await fs.readFile(sessionFile, "utf8");
  }
  const agentCalls = () => callGatewaySpy.mock.calls.filter(([call]) => call.method === "agent");

  for (const [chat, sessionKey, entry] of [
    ["a web chat", WEB_CHAT, {}],
    ["a chat on a channel", CHANNEL_CHAT, { lastChannel: "telegram", lastAccountId: "work", lastTo: "chat-42" }],
  ] as const) {
    it(`leaves one line in ${chat}, with no turn and nothing sent on a channel`, async () => {
      configureChannels(["telegram"]);
      const readTranscript = await seedBusyChat(sessionKey, entry);
      callGatewaySpy.mockImplementation(async (call: GatewayCall) => {
        if (call.method === "agent") {
          throw Object.assign(new Error("send blocked by session policy"), { gatewayCode: "INVALID_REQUEST" });
        }
        return {};
      });

      expect(await announce(sessionKey)).toBe(true);

      await vi.waitFor(async () => expect(await readTranscript()).toContain("session-input-failed"), {
        timeout: 5_000,
      });
      const lines = (await readTranscript()).split("\n").filter((line) => line.includes("session-input-failed"));
      expect(lines).toHaveLength(1);
      expect(JSON.stringify(JSON.parse(lines[0] ?? ""))).toContain(
        JSON.stringify(
          `The result of the helper "look something up" could not be delivered to this chat and will not be retried. Open the helper's chat to read it.`,
        ).slice(1, -1),
      );
      expect(lines[0]).toContain(HELPER_CHAT);
      expect(agentCalls()).toHaveLength(3);
      expect(agentCommand).not.toHaveBeenCalled();
    });
  }

  it("counts as delivered when an earlier try was accepted and only its answer was lost", async () => {
    configureChannels(["telegram"]);
    const readTranscript = await seedBusyChat(WEB_CHAT);
    callGatewaySpy.mockImplementation(async (call: GatewayCall) => {
      if (call.method !== "agent") {
        return {};
      }
      const firstTry = agentCalls().length === 1;
      const result = await callAgentMethod(call);
      if (firstTry) {
        // The gateway forgets the answer it gave after a few minutes, and keeps the receipt.
        context.dedupe.clear();
        throw new Error("gateway timeout after 90000ms");
      }
      return result;
    });

    expect(await announce(WEB_CHAT)).toBe(true);

    await onlyRun();
    expect(agentCalls()).toHaveLength(2);
    expect(await readTranscript()).not.toContain("session-input-failed");
  });

  it("starts one turn for each result when their direct tries were accepted and only the answers were lost", async () => {
    configureChannels(["telegram"]);
    // The queue waits its debounce here, so both results are in it before the first one goes out.
    vi.stubEnv("PLAYER_ONE_TEST_FAST", undefined);
    try {
      await seedBusyChat(WEB_CHAT, { queueDebounceMs: 500 });
      callGatewaySpy.mockImplementation(async (call: GatewayCall) => {
        if (call.method !== "agent") {
          return {};
        }
        const result = await callAgentMethod(call);
        if (call.expectFinal) {
          throw new Error("the connection closed before the answer");
        }
        return result;
      });

      const helpers = ["agent:main:subagent:one", "agent:main:subagent:two"];
      const sent = helpers.map((childSessionKey) =>
        announce(WEB_CHAT, { childSessionKey, expectsCompletionMessage: true }),
      );
      expect(await Promise.all(sent)).toEqual([true, true]);

      await vi.waitFor(() => expect(agentCalls()).toHaveLength(4), { timeout: 5_000 });
      expect(agentCommand).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
