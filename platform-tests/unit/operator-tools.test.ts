/**
 * Characterisation pins for the four `operator_*` agent tools
 * (plugin-migration chunk 16, rows B1-B4 of the chunk's TESTS.md).
 *
 * These are the agent's whole vocabulary for reaching a human: ask and wait,
 * notify one-way, drop a one-click nudge in the bell, and configure where the
 * operator is reachable. None had a test. Their NAMES, descriptions and
 * parameter schemas are contract -- `agent-tool-groups.ts`, the toolset
 * definitions and the required-runtime floor name them (the jail floor names none
 * since the operator ruled operator_notify off it, 2026-10-20), and
 * the description is what the model reads to choose between ask and notify.
 *
 * The registry and its SQLite are real, so the tools are pinned against what
 * they actually do to a request row. Only the config store is doubled: it
 * writes `operator.json` into the resolved state directory.
 *
 * The double names `channels/operator/store.js`, the runtime module, which is
 * what the tools reach both through the seam today and directly after the move
 * -- so it does not go inert when they relocate.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readOperatorChannelConfig: vi.fn(),
  writeOperatorChannelConfig: vi.fn(),
}));

vi.mock("../../runtime/src/channels/operator/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: mocks.writeOperatorChannelConfig,
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

import { createOperatorAskTool } from "../../runtime/src/agents/tools/operator/ask.js";
import { createOperatorChannelConfigTool } from "../../runtime/src/agents/tools/operator/channel-config.js";
import { createOperatorNotifyTool } from "../../runtime/src/agents/tools/operator/notify.js";
import { createOperatorOpenChatTool } from "../../runtime/src/agents/tools/operator/open-chat.js";
import type { TakeOnCardPendingDeps } from "../../runtime/src/agents/tools/policy/take-on-card.js";
import {
  clearOperatorChannelAdapters,
  getOperatorRequest,
  respondToOperatorRequest,
  setOpenChatAgentExistsReaderForTests,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline,
} from "../../runtime/src/channels/operator/registry.js";
import {
  AGENT_ASK_DEFAULT_TTL_MS,
  installOperatorChatBridge,
  type OperatorChatBridge,
} from "../../runtime/src/channels/operator/request-entries.js";
import { switchContactMode } from "../../runtime/src/notifications/index.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

type ToolResult = { content: Array<{ type: "text"; text: string }> };

let tmpDb: string;
let sent: Array<{ channel: string; text: string }>;

type Delivered = Parameters<OperatorChatBridge["deliverTurn"]>[0];
let delivered: Delivered[];
let uninstallBridge: (() => void) | null = null;

const ASKING_CHAT = "agent:main:aa:chat-1";

/** The gateway's session writers, recorded instead of written. */
function installBridge(): void {
  delivered = [];
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (params) => {
      delivered.push(params);
    },
    chatTitle: (sessionKey) => (sessionKey === ASKING_CHAT ? "Release checklist" : undefined),
  });
}

/** Every tool answers with exactly one JSON text part. */
function payload(result: unknown): any {
  const r = result as ToolResult;
  expect(r.content).toHaveLength(1);
  expect(r.content[0].type).toBe("text");
  return JSON.parse(r.content[0].text);
}

function configure(
  channels: Record<string, Array<Record<string, string>>>,
  routing: Record<string, string[]> = {},
): void {
  setOperatorConfigReader(() => ({ channels, routing }) as never);
  mocks.readOperatorChannelConfig.mockReturnValue({ channels, routing });
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-tools-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  sent = [];
  mocks.readOperatorChannelConfig.mockReset();
  mocks.writeOperatorChannelConfig.mockReset();
  mocks.readOperatorChannelConfig.mockReturnValue({});
  mocks.writeOperatorChannelConfig.mockResolvedValue(undefined);
  clearOperatorChannelAdapters();
  setOperatorOutboundSender(async ({ channel, text }) => {
    sent.push({ channel, text });
    return { ok: true, messageId: `m-${sent.length}`, conversationId: "c-1" };
  });
  setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
});

afterEach(() => {
  vi.useRealTimers();
  uninstallBridge?.();
  uninstallBridge = null;
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOpenChatAgentExistsReaderForTests(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("operator_ask: the tool's contract (B1)", () => {
  it("declares the name, label, description and schema the model reads", () => {
    const tool = createOperatorAskTool("main", "agent:main:aa:1");
    expect(tool.name).toBe("operator_ask");
    expect(tool.label).toBe("Ask Operator");
    expect(tool.description).toBe(
      "Ask the human operator a question and wait briefly for a reply. Routes to every configured channel (Telegram, Slack, in-app, etc.). If the operator does not reply within ~60s, returns status: 'pending', and their answer is delivered to this chat whenever it arrives. The question expires after 24 hours unless you set timeoutMs.",
    );
    expect(tool.parameters).toEqual({
      type: "object",
      required: ["question"],
      properties: {
        question: {
          type: "string",
          description: "The question to put to the human operator, in one line.",
        },
        context: {
          type: "string",
          description:
            "Context the operator needs to answer, in one to three short lines: what it is about, and what happens if nobody answers. Your recommendation goes in recommendation, not here. A link goes on its own line; no internal ids. It shows under the question in the bell, the organisation pop-up and the live arc's Needs you card. The communication skill has an example.",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional choices, two to ten short ones. The operator gets them as buttons where the channel has buttons and as a numbered list elsewhere; the answer is the chosen option's text, or the operator's own words if they write something else.",
        },
        recommendation: {
          type: "string",
          description:
            "Your recommended answer: one of the options, or a short line of your own, at most 80 characters. It shows first and highlighted, and pressing it answers with it.",
        },
        urgency: {
          type: "string",
          enum: ["urgent", "normal", "low", "critical", "quiet", "fyi"],
          description:
            "How important this is: 'urgent' (requires a one-line reason), 'normal' (default), or 'low'. Legacy aliases ('critical', 'quiet', 'fyi') are still accepted for two releases.",
        },
        reason: {
          type: "string",
          description:
            "Required when urgency is 'urgent' (or legacy 'critical'): a one-line reason explaining why this needs the operator now (shown to them, max 200 characters).",
        },
        timeoutMs: {
          type: "number",
          description:
            "Optional deadline. After this duration, the request is marked timed_out. Default: 24 hours. In-flow asks should usually let the flow's own timer manage this.",
        },
        hold: {
          type: "boolean",
          description:
            "Set true when asking live in this chat. Stores the question hidden from the inbox with no notification until settled in chat or released after the hold timeout or session end.",
        },
      },
    });
  });
});

describe("operator_ask: behaviour (B1)", () => {
  it("attributes the request to the calling agent and session, defaulting urgency", async () => {
    const tool = createOperatorAskTool("planner", "agent:planner:aa:7");
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "ship it?", context: "the release" });
    await vi.advanceTimersByTimeAsync(0);

    const rows = getDb().prepare("SELECT id FROM operator_requests").all() as Array<{ id: string }>;
    expect(rows).toHaveLength(1);
    expect(getOperatorRequest(rows[0].id)).toMatchObject({
      question: "ship it?",
      context: "the release",
      urgency: "normal",
      source: { kind: "agent", agentId: "planner", sessionKey: "agent:planner:aa:7" },
    });

    await vi.advanceTimersByTimeAsync(60_000);
    await run;
  });

  it("files a recommendation as the option it names, in that option's own words", async () => {
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "ship it?", options: ["Ship", "Hold"], recommendation: " hold " });
    await vi.advanceTimersByTimeAsync(0);

    const { id } = getDb().prepare("SELECT id FROM operator_requests").get() as { id: string };
    expect(getOperatorRequest(id)).toMatchObject({ options: ["Ship", "Hold"], recommendation: "Hold" });

    await vi.advanceTimersByTimeAsync(60_000);
    await run;
  });

  it("refuses a recommendation over 80 characters, and asks nothing", async () => {
    const answer = payload(
      await createOperatorAskTool("main", ASKING_CHAT).execute("id", {
        question: "ship it?",
        recommendation: "x".repeat(81),
      }),
    );

    expect(answer).toMatchObject({ ok: false, error: "recommendation_too_long" });
    expect(answer.message).toContain("80 characters");
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM operator_requests").get()).toEqual({ n: 0 });
  });

  it("falls back to `unknown` when the context gives no agent id", async () => {
    const tool = createOperatorAskTool();
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "who am I?" });
    await vi.advanceTimersByTimeAsync(0);

    const row = getDb().prepare("SELECT source FROM operator_requests").get() as { source: string };
    expect(JSON.parse(row.source)).toEqual({ kind: "agent", agentId: "unknown" });

    await vi.advanceTimersByTimeAsync(60_000);
    await run;
  });

  it("returns the answer as soon as the operator replies", async () => {
    const tool = createOperatorAskTool("main");
    vi.useFakeTimers();
    const run = tool.execute("id", {
      question: "ship it?",
      urgency: "critical",
      reason: "Release window closes soon.",
    });
    await vi.advanceTimersByTimeAsync(0);

    const { id } = getDb().prepare("SELECT id FROM operator_requests").get() as { id: string };
    await respondToOperatorRequest({ requestId: id, answer: "yes, ship", via: "telegram" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(payload(await run)).toEqual({
      requestId: id,
      token: expect.any(String),
      status: "answered",
      answer: "yes, ship",
      answeredVia: "telegram",
      notifiedChannels: ["in-app"],
      failedChannels: [],
    });
  });

  it("reports a terminal cancel or timeout without an answer", async () => {
    for (const status of ["cancelled", "timed_out"] as const) {
      const tool = createOperatorAskTool("main");
      vi.useFakeTimers();
      const run = tool.execute("id", { question: `q-${status}` });
      await vi.advanceTimersByTimeAsync(0);

      const { id } = getDb().prepare("SELECT id FROM operator_requests WHERE question = ?").get(`q-${status}`) as {
        id: string;
      };
      getDb().prepare("UPDATE operator_requests SET status = ? WHERE id = ?").run(status, id);
      await vi.advanceTimersByTimeAsync(1_000);

      const answer = payload(await run);
      expect(answer).toMatchObject({ requestId: id, status });
      expect(answer).not.toHaveProperty("answer");
      vi.useRealTimers();
    }
  });

  it("gives up after the poll window with a pending status and a polling hint, outside a chat", async () => {
    const tool = createOperatorAskTool("main");
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "no reply coming" });
    await vi.advanceTimersByTimeAsync(61_000);

    expect(payload(await run)).toMatchObject({
      status: "pending",
      hint: "Poll operator.getRequest({requestId}) to retrieve the answer when the operator replies.",
    });
  });

  it("requires a one-line reason at urgent on operator_ask with a helpful missing-field message", async () => {
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    const missing = payload(await tool.execute("id", { question: "wake up?", urgency: "urgent" }));
    expect(missing).toMatchObject({ ok: false, error: "urgent_reason_required" });
    expect(String(missing.message)).toContain("reason");
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM operator_requests").get()).toEqual({ n: 0 });

    const tooLong = payload(
      await tool.execute("id", { question: "wake up?", urgency: "urgent", reason: "x".repeat(201) }),
    );
    expect(tooLong).toMatchObject({ ok: false, error: "urgent_reason_too_long" });
  });

  it("reports the fan-out failures alongside the status", async () => {
    configure({ telegram: [{ chat_id: "1", label: "personal" }] }, { normal: ["telegram"] });
    setOperatorOutboundSender(async () => ({ ok: false, error: "chat not found" }));
    const tool = createOperatorAskTool("main");
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "ship it?" });
    await vi.advanceTimersByTimeAsync(61_000);

    expect(payload(await run)).toMatchObject({
      notifiedChannels: ["in-app"],
      failedChannels: [{ channel: "telegram[personal]", error: "chat not found" }],
    });
  });
});

describe("operator_notify (B2)", () => {
  it("declares its contract, and says in the description that it does not wait", () => {
    const tool = createOperatorNotifyTool("main");
    expect(tool.name).toBe("operator_notify");
    expect(tool.label).toBe("Notify Operator");
    expect(tool.description).toBe(
      "Send a one-way notification to the operator across every configured channel (Telegram, Slack, in-app, etc.). Does NOT wait for a reply. Use operator_ask when a reply is needed and your tool policy includes it.",
    );
    expect(tool.parameters).toEqual({
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", description: "The notification text the operator should see." },
        urgency: {
          type: "string",
          enum: ["urgent", "normal", "low", "critical", "quiet", "fyi"],
          description:
            "How important this is: 'urgent' (requires a one-line reason), 'normal' (default), or 'low'. Legacy aliases ('critical', 'quiet', 'fyi') are still accepted for two releases.",
        },
        reason: {
          type: "string",
          description:
            "Required when urgency is 'urgent' (or legacy 'critical'): a one-line reason explaining why this needs the operator now (shown to them, max 200 characters).",
        },
      },
    });
  });

  it("sends without the reply footer and closes the row as notify_only", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });

    const answer = payload(
      await createOperatorNotifyTool("main").execute("id", {
        message: "the build is red",
      }),
    );

    expect(answer).toEqual({
      notified: true,
      inInbox: true,
      channels: ["telegram", "in-app"],
      failedChannels: [],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("the build is red");
    expect(sent[0].text).not.toContain("Reply here to answer");

    const row = getDb().prepare("SELECT status, cancelReason FROM operator_requests").get() as {
      status: string;
      cancelReason: string;
    };
    expect(row).toEqual({ status: "cancelled", cancelReason: "notify_only" });
  });

  it("leaves the notice unread in the bell until the operator reads it (#880)", async () => {
    configure({}, {});

    await createOperatorNotifyTool("main").execute("id", { message: "in-app only" });

    const row = getDb()
      .prepare("SELECT status, cancelReason, expectsReply, noticeUnread FROM operator_requests")
      .get() as Record<string, unknown>;
    // Still closed at once, since nothing waits on it; unread for the bell.
    expect(row).toEqual({ status: "cancelled", cancelReason: "notify_only", expectsReply: 0, noticeUnread: 1 });
  });

  it("reports the failure while still counting the in-app mirror as notified", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { critical: ["telegram"] });
    setOperatorOutboundSender(async () => ({ ok: false, error: "offline" }));

    const answer = payload(
      await createOperatorNotifyTool("main").execute("id", {
        message: "x",
        urgency: "critical",
        reason: "Service is down.",
      }),
    );

    // in-app always mirrors, so `channels` is never empty and `notified` stays
    // true even when every external channel failed. Pinned as it is: a caller
    // reading `notified` alone learns nothing about delivery.
    expect(answer.channels).toEqual(["in-app"]);
    expect(answer.notified).toBe(true);
    expect(answer.failedChannels).toEqual([{ channel: "telegram", error: "offline" }]);
  });

  it("requires a one-line reason at urgent on operator_notify and prepends it on full-payload channels", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { urgent: ["telegram"] });
    const missing = payload(
      await createOperatorNotifyTool("main").execute("id", { message: "Disk full", urgency: "urgent" }),
    );
    expect(missing).toMatchObject({ ok: false, error: "urgent_reason_required" });
    expect(String(missing.message)).toContain("reason");
    expect(sent).toEqual([]);

    const okRes = payload(
      await createOperatorNotifyTool("main").execute("id", {
        message: "Disk full",
        urgency: "urgent",
        reason: "Root volume is at 99%.\nNext backup will fail.",
      }),
    );
    expect(okRes).toMatchObject({ notified: true, channels: ["telegram", "in-app"] });
    expect(sent[0]?.text).toBe("Urgent: Root volume is at 99%. Next backup will fail.\n\nDisk full");
  });

  it("routes by the urgency tier the caller names, not by `normal`", async () => {
    configure({ telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] }, { normal: ["telegram"], fyi: ["slack"] });

    await createOperatorNotifyTool("main").execute("id", { message: "quiet one", urgency: "fyi" });
    expect(sent.map((s) => s.channel)).toEqual(["slack"]);
  });

  it("reports that a quiet notice in Sleep mode is in the Inbox and not resent", async () => {
    switchContactMode({ modeId: "sleep" });

    const answer = payload(
      await createOperatorNotifyTool("general").execute("id", {
        message: "Quiet status report",
        urgency: "low",
      }),
    );

    expect(answer).toEqual({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Sleep",
      note: "Recorded in the operator's Inbox. No channel was pinged because the operator's active mode (Sleep) does not send alerts for low notices. Do not resend.",
    });
    expect(sent).toEqual([]);
    const row = getDb()
      .prepare("SELECT question, status, cancelReason, noticeUnread FROM operator_requests")
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      question: "Quiet status report",
      status: "cancelled",
      cancelReason: "notify_only",
      noticeUnread: 1,
    });
  });
});

describe("operator_open_chat (B3)", () => {
  it("declares its contract, and says in the description that it is in-app only", () => {
    const tool = createOperatorOpenChatTool("main");
    expect(tool.name).toBe("operator_open_chat");
    expect(tool.label).toBe("Open-chat notification");
    expect(tool.description).toBe(
      "Drop a one-click notification in the operator's in-app bell that opens a fresh chat (with a chosen agent, default main) and starts a given prompt. In-app only -- does NOT wait for a reply and does NOT fan out to external channels.",
    );
    expect(tool.parameters).toMatchObject({
      type: "object",
      required: ["prompt"],
    });
    expect(Object.keys((tool.parameters as any).properties)).toEqual(["prompt", "message", "agentId", "buttonLabel"]);
  });

  it("mints an in-app open_chat row and never fans out", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });
    setOpenChatAgentExistsReaderForTests((id) => id === "helper");

    const answer = payload(
      await createOperatorOpenChatTool("main").execute("id", {
        prompt: "Explain the new memory systems",
        message: "Learn the memory systems",
        agentId: "helper",
        buttonLabel: "Show me",
      }),
    );

    expect(answer).toEqual({ notified: true, requestId: expect.any(String) });
    expect(sent).toEqual([]);
    expect(getOperatorRequest(answer.requestId)).toMatchObject({
      question: "Learn the memory systems",
      urgency: "low",
      channels: ["in-app"],
      status: "pending",
      source: { kind: "agent", agentId: "main" },
      action: {
        kind: "open_chat",
        agentId: "helper",
        prompt: "Explain the new memory systems",
        label: "Show me",
      },
    });
  });

  it("defaults the bell text to the prompt", async () => {
    const answer = payload(
      await createOperatorOpenChatTool("main").execute("id", {
        prompt: "Just this",
      }),
    );
    expect(getOperatorRequest(answer.requestId)?.question).toBe("Just this");
  });

  it("propagates the unknown-agent refusal rather than swallowing it (#477)", async () => {
    setOpenChatAgentExistsReaderForTests(() => false);
    await expect(createOperatorOpenChatTool("main").execute("id", { prompt: "go", agentId: "ghost" })).rejects.toThrow(
      'unknown agent id "ghost"',
    );
    expect(getDb().prepare("SELECT id FROM operator_requests").all()).toEqual([]);
  });
});

describe("operator_channel_config (B4)", () => {
  const tool = () => createOperatorChannelConfigTool();

  it("declares its contract and its four actions", () => {
    expect(tool().name).toBe("operator_channel_config");
    expect(tool().label).toBe("Configure Operator Channels");
    expect(tool().description).toBe(
      "Configure how the operator wants to be reached. Set Telegram chat id, Slack user id, email address, etc., and Current-mode routing per level (urgent, normal, low). A channel can have multiple targets (e.g. two Telegram chats). The inbox always records every item; the active mode picks which channels (including the in-app bell) deliver it. This is a configuration tool: to send the operator a message, use operator_notify, or operator_ask when you need an answer.",
    );
    // mai, 2026-09-26: an agent asked to message the operator used `test`,
    // which sent a fixed line, and the operator's reply had nothing to answer.
    expect((tool().parameters as any).properties.action.description).toContain(
      "it cannot carry your text and is not a way to message the operator (use operator_notify or operator_ask)",
    );
    expect((tool().parameters as any).properties.action.enum).toEqual(["get", "set", "clear", "test"]);
    expect(Object.keys((tool().parameters as any).properties)).toEqual(["action", "channels", "routing", "channel"]);
  });

  it("get normalises the stored document", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: { chat_id: 12345 } },
      routing: { default: ["telegram"] },
    });

    expect(payload(await tool().execute("id", { action: "get" }))).toEqual({
      channels: { telegram: [{ chat_id: "12345" }] },
      routing: { default: ["telegram"] },
    });
  });

  it("set merges targets and routing, wrapping a bare object and coercing values", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { slack: [{ user_id: "u" }] },
      routing: { default: ["slack"] },
    });

    const answer = payload(
      await tool().execute("id", {
        action: "set",
        channels: { telegram: { chat_id: 999, muted: false } },
        routing: { critical: ["telegram", "slack"] },
      }),
    );

    expect(answer).toEqual({
      channels: {
        slack: [{ user_id: "u" }],
        telegram: [{ chat_id: "999", muted: "false" }],
      },
      routing: { default: ["slack"], urgent: ["telegram", "slack"] },
      message: "Operator channel config updated.",
    });
    expect(mocks.writeOperatorChannelConfig).toHaveBeenCalledTimes(1);
    expect(mocks.writeOperatorChannelConfig.mock.calls[0][0]).toEqual({
      channels: answer.channels,
      routing: answer.routing,
    });
  });

  /** The operator's card, answered by hand, and the notes the asking chat got (as channel-config-verifier.test.ts). */
  function cardRig() {
    const answers: Array<(yes: boolean | null) => void> = [];
    const notes: string[] = [];
    const deps: TakeOnCardPendingDeps = {
      askOperator: () => new Promise<boolean | null>((resolve) => answers.push(resolve)),
      askingOrigin: () => ({ origin: "operator", passedOn: false }),
      deliverNote: async (params) => {
        notes.push(String((params.input as { text?: unknown }).text));
      },
      recordNote: async (params) => {
        notes.push(params.text);
      },
    };
    const answer = async (yes: boolean | null) => {
      answers.shift()?.(yes);
      await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
    };
    return { deps, notes, answer };
  }

  it("set deletes a channel given null, on the operator's yes", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1" }] },
    });
    const rig = cardRig();
    const cardTool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });

    expect(payload(await cardTool.execute("id", { action: "set", channels: { telegram: null } }))).toMatchObject({
      pending: true,
    });
    expect(mocks.writeOperatorChannelConfig).not.toHaveBeenCalled();

    await rig.answer(true);
    expect(rig.notes[0]).toContain("the change to the alert channels is made");
    expect(mocks.writeOperatorChannelConfig).toHaveBeenCalledTimes(1);
    expect(mocks.writeOperatorChannelConfig.mock.calls[0]?.[0]).toMatchObject({ channels: {} });
  });

  it("clear drops the channel AND filters it out of every routing tier, on the operator's yes", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] },
      routing: { default: ["telegram", "slack"], critical: ["telegram"] },
    });
    const rig = cardRig();
    const cardTool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });

    expect(payload(await cardTool.execute("id", { action: "clear", channel: "telegram" }))).toMatchObject({
      channel: "telegram",
      pending: true,
    });
    expect(mocks.writeOperatorChannelConfig).not.toHaveBeenCalled();

    await rig.answer(true);
    expect(rig.notes[0]).toContain('the change to the "telegram" channel is made');
    expect(mocks.writeOperatorChannelConfig).toHaveBeenCalledTimes(1);
    expect(mocks.writeOperatorChannelConfig.mock.calls[0]?.[0]).toEqual({
      channels: { slack: [{ user_id: "u" }] },
      routing: { default: ["slack"], urgent: [] },
    });
  });

  it("refuses clear and test without a channel", async () => {
    for (const action of ["clear", "test"]) {
      expect(payload(await tool().execute("id", { action }))).toEqual({
        error: "missing_param",
        message: `channel is required for action=${action}`,
      });
    }
    expect(mocks.writeOperatorChannelConfig).not.toHaveBeenCalled();
  });

  it("test refuses an unconfigured channel before sending anything", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });

    expect(payload(await tool().execute("id", { action: "test", channel: "telegram" }))).toEqual({
      error: "not_configured",
      message: "No targets configured for channel 'telegram'. Use action=set first.",
    });
    expect(sent).toEqual([]);
    expect(getDb().prepare("SELECT id FROM operator_requests").all()).toEqual([]);
  });

  it("test allows in-app with no targets, because the bell needs none", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });
    configure({}, {});

    expect(payload(await tool().execute("id", { action: "test", channel: "in-app" }))).toMatchObject({
      channel: "in-app",
      ok: true,
    });
  });

  it("test sends one throwaway fyi ask and closes it as test_send", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, {});

    const answer = payload(await tool().execute("id", { action: "test", channel: "telegram" }));

    expect(answer).toMatchObject({ channel: "telegram", ok: true, failed: [] });
    expect(sent.map((s) => s.channel)).toEqual(["telegram"]);
    expect(sent[0].text).toContain("Test notification from operator_channel_config at");
    expect(sent[0].text).not.toContain("Reply here to answer");

    const row = getDb().prepare("SELECT status, cancelReason, urgency FROM operator_requests").get() as Record<
      string,
      string
    >;
    expect(row).toEqual({ status: "cancelled", cancelReason: "test_send", urgency: "low" });
  });

  it("test reports the per-target failure for the channel under test", async () => {
    configure({ telegram: [{ chat_id: "1", label: "work" }] }, {});
    setOperatorOutboundSender(async () => ({ ok: false, error: "chat not found" }));

    expect(payload(await tool().execute("id", { action: "test", channel: "telegram" }))).toEqual({
      channel: "telegram",
      ok: false,
      failed: [{ channel: "telegram[work]", error: "chat not found" }],
      error: "chat not found",
    });
  });
});

/**
 * mai, 2026-09-26: an agent asked the operator something from a chat, the
 * operator answered a minute later on Telegram, and the chat never heard back.
 * `operator_ask` returned `pending` after its sixty-second wait and nothing
 * delivered the answer afterwards. These pin the loop closed: an answer inside
 * the wait comes back from the tool, an answer after it comes to the chat, and
 * never both.
 */
describe("operator_ask: the answer reaches the asking chat", () => {
  async function askAndWaitOut(question: string): Promise<string> {
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question });
    await vi.advanceTimersByTimeAsync(61_000);
    const answer = payload(await run);
    expect(answer).toMatchObject({
      status: "pending",
      hint: "The operator has not answered yet. Their answer will be delivered to this chat when it arrives, so do not poll or ask again. The question expires if it is not answered in time.",
    });
    return answer.requestId;
  }

  it("delivers an answer given after the wait ended to the asking chat, with the question and the answer", async () => {
    installBridge();
    const requestId = await askAndWaitOut("ship the release?");

    const result = await respondToOperatorRequest({
      requestId,
      answer: "yes, ship it",
      via: "telegram",
      from: { conversationId: "c-1", senderId: "op", sessionKey: "agent:main:main" },
    });

    expect(result).toMatchObject({ ok: true, sourceHandled: true });
    expect(delivered).toHaveLength(1);
    const [turn] = delivered;
    expect(turn).toMatchObject({
      sessionKey: ASKING_CHAT,
      idempotencyKey: `operator-request:${requestId}:answered:${ASKING_CHAT}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "operator-request",
        rollupKey: `operator-request:${requestId}`,
        modelContextLimit: 1,
        data: {
          source: "operator-request",
          event: "answered",
          requestId,
          kind: "ask",
          fromSessionKey: ASKING_CHAT,
          via: "telegram",
          uiMessage: "The operator answered on telegram",
        },
      },
    });
    expect(turn.input.text).toContain(
      `The operator answered your question (operator request ${requestId}) on telegram.`,
    );
    expect(turn.input.text).toContain("Question: ship the release?");
    expect(turn.input.text).toContain("Answer: yes, ship it");
    expect(turn.input.text).toContain("Carry on with the work that was waiting for this answer");
  });

  it("returns an answer given inside the wait from the tool, and does not deliver it a second time", async () => {
    installBridge();
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "quick one?" });
    await vi.advanceTimersByTimeAsync(0);

    const { id } = getDb().prepare("SELECT id FROM operator_requests").get() as { id: string };
    const result = await respondToOperatorRequest({ requestId: id, answer: "yes", via: "in-app" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(payload(await run)).toMatchObject({ status: "answered", answer: "yes" });
    expect(result.sourceHandled).toBe(true);
    expect(delivered).toEqual([]);
  });

  it("returns an answer recorded in the wait's last interval rather than losing it", async () => {
    installBridge();
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "last second?" });
    // The last poll ran at 59s; the tool is asleep until 60s, when its loop ends.
    await vi.advanceTimersByTimeAsync(59_500);

    const { id } = getDb().prepare("SELECT id FROM operator_requests").get() as { id: string };
    await respondToOperatorRequest({ requestId: id, answer: "just in time", via: "telegram" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(payload(await run)).toMatchObject({ status: "answered", answer: "just in time" });
    expect(delivered).toEqual([]);
  });

  it("gives an ask with no deadline 24 hours, then the sweep clears it, tells the chat, and a late reply goes nowhere", async () => {
    installBridge();
    const requestId = await askAndWaitOut("still there?");
    const created = Date.parse(getOperatorRequest(requestId)!.createdAt);
    expect(Date.parse(getOperatorRequest(requestId)!.deadline!)).toBe(created + AGENT_ASK_DEFAULT_TTL_MS);

    vi.setSystemTime(created + AGENT_ASK_DEFAULT_TTL_MS - 60_000);
    expect(await timeoutPastDeadline()).toEqual({ timedOut: 0 });
    expect(getOperatorRequest(requestId)?.status).toBe("pending");

    vi.setSystemTime(created + AGENT_ASK_DEFAULT_TTL_MS + 1_000);
    expect(await timeoutPastDeadline()).toEqual({ timedOut: 1 });
    expect(getOperatorRequest(requestId)?.status).toBe("timed_out");
    // The chat that asked is told nobody answered, rather than waiting on.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      sessionKey: ASKING_CHAT,
      idempotencyKey: `operator-request:${requestId}:expired:${ASKING_CHAT}`,
      input: { type: "operator-request", severity: "warn", data: { event: "expired", requestId } },
    });
    expect(delivered[0].input.text).toContain(
      `Nobody answered your inbox entry (operator request ${requestId}) in the inbox before it expired`,
    );

    expect(await respondToOperatorRequest({ requestId, answer: "too late", via: "telegram" })).toMatchObject({
      ok: false,
      error: "already_timed_out",
    });
    expect(delivered).toHaveLength(1);
  });

  it("reports a timeout inside the wait from the tool, and tells the chat nothing more", async () => {
    installBridge();
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "quick?", timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(11_000);
    await timeoutPastDeadline();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(payload(await run)).toMatchObject({ status: "timed_out" });
    expect(delivered).toEqual([]);
  });

  it("keeps a deadline the agent chose", async () => {
    const tool = createOperatorAskTool("main", ASKING_CHAT);
    vi.useFakeTimers();
    const run = tool.execute("id", { question: "soon?", timeoutMs: 5 * 60_000 });
    await vi.advanceTimersByTimeAsync(61_000);
    const { requestId } = payload(await run);
    const row = getOperatorRequest(requestId)!;
    expect(Date.parse(row.deadline!) - Date.parse(row.createdAt)).toBe(5 * 60_000);
  });
});

describe("every operator tool records the calling agent and chat as the source", () => {
  it("operator_notify", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, { normal: ["telegram"] });
    await createOperatorNotifyTool("main", ASKING_CHAT).execute("id", { message: "done" });
    const row = getDb().prepare("SELECT source, deadline FROM operator_requests").get() as {
      source: string;
      deadline: string | null;
    };
    expect(JSON.parse(row.source)).toEqual({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });
    // A notice waits for nothing, so it gets no deadline.
    expect(row.deadline).toBeNull();
  });

  it("operator_open_chat", async () => {
    const answer = payload(await createOperatorOpenChatTool("main", ASKING_CHAT).execute("id", { prompt: "go" }));
    expect(getOperatorRequest(answer.requestId)?.source).toEqual({
      kind: "agent",
      agentId: "main",
      sessionKey: ASKING_CHAT,
    });
  });

  it("operator_channel_config's test send, which used to call itself `operator_channel_config`", async () => {
    configure({ telegram: [{ chat_id: "1" }] }, {});
    await createOperatorChannelConfigTool("main", ASKING_CHAT).execute("id", { action: "test", channel: "telegram" });
    const row = getDb().prepare("SELECT source FROM operator_requests").get() as { source: string };
    expect(JSON.parse(row.source)).toEqual({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });
  });
});
