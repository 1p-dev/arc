import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { listOwnQuestions } from "./own-questions.js";
import { pretendOriginOf } from "./pretend-origin.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  escalateDueReminders,
  getOperatorRequest,
  listOperatorRequests,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  stopOperatorDeadlineTimer,
  type OperatorOutboundSender,
  type OperatorRequestSource,
} from "./registry.js";

/**
 * A question a chat of a pretend project asks stays in that project (D-1127: "never let a test write to the real arc's
 * records or Frank's Now"). It goes to no channel of the operator's whatever its urgency, it has no reminder to push it
 * later, and every list that is the operator's own leaves it out: Alerts, the bell, Activity, a harness's decisions.
 * The pretend arc's Now and the asking chat's own list are the only readers that ask for it. On the real registry over
 * an in-memory database, with the outbound sender recorded.
 */

const PRETEND_CHAT = "agent:main:aa:pretend-chat";
const REAL_CHAT = "agent:main:aa:real-chat";
const PRETEND = { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT } as const;
const REAL = { kind: "agent", agentId: "main", sessionKey: REAL_CHAT } as const;
const START = Date.parse("2026-11-27T10:00:00.000Z");

let sends: Array<Parameters<OperatorOutboundSender>[0]>;

/** The pretend rule as setup wires it, over the chats this test files in a pretend project. */
const fromPretendChat = (source: OperatorRequestSource) =>
  source.kind === "agent" && source.sessionKey === PRETEND_CHAT;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  sends = [];
  setOperatorOutboundSender(async (params) => {
    sends.push(params);
    return { ok: true, messageId: `m-${sends.length}`, conversationId: "c-1" };
  });
  setOperatorConfigReader(() => ({
    channels: { telegram: [{ chat_id: "c-1" }] },
    routing: { default: ["telegram"], normal: ["telegram"], critical: ["telegram"], fyi: ["in-app"] },
  }));
  setOperatorPretendOrigin(fromPretendChat);
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOperatorPretendOrigin(null);
  clearOperatorChannelAdapters();
});

/** What the RPC the operator's pages read answers, for these params. */
async function listedByTheRpc(params: Record<string, unknown>): Promise<string[]> {
  let answered: { requests?: Array<{ id: string }> } | undefined;
  await operatorHandlers["operator.listRequests"]({
    params,
    respond: (_ok: boolean, payload: unknown) => {
      answered = payload as typeof answered;
    },
  } as never);
  return (answered?.requests ?? []).map((request) => request.id);
}

describe("a question raised in a pretend project reaches no channel of the operator's", () => {
  it.each([
    ["fyi", "low"],
    ["low", "low"],
    ["normal", "normal"],
    ["critical", "urgent"],
    ["urgent", "urgent"],
  ] as const)("at %s urgency, whatever channels the caller names", async (urgency, expected) => {
    const asked = await askOperator({
      question: "Ship it?",
      source: PRETEND,
      urgency,
      ...(expected === "urgent" ? { reason: "Pretend test urgent reason." } : {}),
      channels: ["telegram"],
    });
    expect(sends).toEqual([]);
    expect(asked.notifiedChannels).toEqual(["in-app"]);
    expect(asked.failedChannels).toEqual([]);
    expect(getOperatorRequest(asked.requestId)).toMatchObject({
      status: "pending",
      channels: ["in-app"],
      urgency: expected,
    });
  });

  it("and a notice raised there goes to none, and is not on the bell", async () => {
    const notified = await notifyOperator({
      message: "Done",
      source: PRETEND,
      urgency: "critical",
      reason: "Pretend urgent notice.",
      channels: ["telegram"],
    });
    expect(sends).toEqual([]);
    expect(listOperatorRequests({ unreadNotices: true })).toEqual([]);
    expect(listOperatorRequests({ unreadNotices: true, includePretend: true }).map((entry) => entry.id)).toEqual([
      notified.requestId,
    ]);
  });

  it("has no reminder to push it later, quiet or not", async () => {
    const asked = await askOperator({ question: "Ship it?", source: PRETEND, quiet: {} });
    expect(getOperatorRequest(asked.requestId)).not.toHaveProperty("remindAt");
    vi.setSystemTime(START + 60 * 60_000);
    expect(await escalateDueReminders()).toEqual({ escalated: 0 });
    expect(sends).toEqual([]);
  });

  it("is still answered like any other: the asking chat's own flow is not touched", async () => {
    const asked = await askOperator({ question: "Ship it?", source: PRETEND });
    const answered = await respondToOperatorRequest({ requestId: asked.requestId, answer: "yes", via: "in-app" });
    expect(answered.ok).toBe(true);
    expect(getOperatorRequest(asked.requestId)).toMatchObject({ status: "answered", answer: "yes" });
    expect(sends).toEqual([]);
  });
});

describe("a question raised anywhere else is as it was", () => {
  it("goes to the channels its urgency routes to", async () => {
    await askOperator({ question: "Ship it?", source: REAL });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ channel: "telegram" });
  });

  it("is never pretend when it came from no chat: a flow, a job, a schedule, a webhook or a harness", async () => {
    for (const source of [
      { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" },
      { kind: "job", jobId: "j" },
      { kind: "cron", cronId: "c" },
      { kind: "webhook", webhookId: "w" },
      { kind: "harness", contactId: "h", displayName: "Codex" },
      { kind: "agent", agentId: "main" },
    ] as const) {
      sends.length = 0;
      await askOperator({ question: "Ship it?", source });
      expect(sends, JSON.stringify(source)).toHaveLength(1);
    }
  });
});

describe("the operator's own lists leave out what a pretend project raised", () => {
  async function askBoth() {
    const real = await askOperator({ question: "Real?", source: REAL });
    const pretend = await askOperator({ question: "Pretend?", source: PRETEND });
    return { real: real.requestId, pretend: pretend.requestId };
  }

  it("on every way of reading them: pending, the history, a cursor read and the RPC the pages use", async () => {
    const { real, pretend } = await askBoth();
    expect(listOperatorRequests({ status: "pending" }).map((entry) => entry.id)).toEqual([real]);
    expect(listOperatorRequests().map((entry) => entry.id)).toEqual([real]);
    expect(
      listOperatorRequests({
        after: { createdAt: new Date(START - 1000).toISOString(), id: "" },
        status: "pending",
      }).map((entry) => entry.id),
    ).toEqual([real]);
    expect(await listedByTheRpc({ status: "pending" })).toEqual([real]);
    expect(await listedByTheRpc({})).toEqual([real]);
    expect(pretend).not.toBe(real);
  });

  it("and cannot be asked for by a caller of the RPC", async () => {
    const { real } = await askBoth();
    expect(await listedByTheRpc({ status: "pending", includePretend: true })).toEqual([real]);
  });

  it("but lists them when asked, for the pretend arc's Now", async () => {
    const { real, pretend } = await askBoth();
    expect(
      listOperatorRequests({ status: "pending", includePretend: true })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual([real, pretend].toSorted());
  });

  it("keeps its page: ten pretend questions newer than the operator's own do not push the own out", async () => {
    const own = [];
    for (let i = 0; i < 3; i += 1) {
      own.push((await askOperator({ question: `Own ${i}?`, source: REAL })).requestId);
    }
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(START + (i + 1) * 1000);
      await askOperator({ question: `Pretend ${i}?`, source: PRETEND });
    }
    expect(
      listOperatorRequests({ status: "pending", limit: 3 })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual(own.toSorted());
  });

  it("and a chat's own questions still include its own, pretend or not", async () => {
    const { pretend } = await askBoth();
    expect(listOwnQuestions(PRETEND_CHAT).map((entry) => entry.id)).toEqual([pretend]);
  });

  it("with no pretend rule wired, nothing is left out", async () => {
    setOperatorPretendOrigin(null);
    const { real, pretend } = await askBoth();
    expect(
      listOperatorRequests({ status: "pending" })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual([real, pretend].toSorted());
  });
});

describe("a request is stamped pretend when it is made, and the lists only read the stamp", () => {
  it("stores the stamp on a pretend project's request, and none on any other", async () => {
    const pretend = await askOperator({ question: "Pretend?", source: PRETEND });
    const real = await askOperator({ question: "Real?", source: REAL });
    expect(getOperatorRequest(pretend.requestId)).toMatchObject({ pretend: true });
    expect(getOperatorRequest(real.requestId)).not.toHaveProperty("pretend");
  });

  it("keeps it when the chat or the setting changes later: the lists do not ask again", async () => {
    const pretend = await askOperator({ question: "Pretend?", source: PRETEND });
    const real = await askOperator({ question: "Real?", source: REAL });
    // The chat has moved to a real project, or the list was emptied; and a real chat is now filed in a pretend one.
    setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === REAL_CHAT);
    expect(listOperatorRequests({ status: "pending" }).map((entry) => entry.id)).toEqual([real.requestId]);
    expect(await listedByTheRpc({ status: "pending" })).toEqual([real.requestId]);
    expect(
      listOperatorRequests({ status: "pending", includePretend: true })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual([pretend.requestId, real.requestId].toSorted());
  });

  it("never asks which chat is a pretend project's when it lists, however many rows it reads", async () => {
    for (let i = 0; i < 5; i += 1) {
      await askOperator({ question: `Q${i}?`, source: REAL });
    }
    const asked: string[] = [];
    setOperatorPretendOrigin((source) => {
      asked.push(JSON.stringify(source));
      return fromPretendChat(source);
    });
    expect(listOperatorRequests({ status: "pending", limit: 3 })).toHaveLength(3);
    expect(listOperatorRequests()).toHaveLength(5);
    expect(await listedByTheRpc({ status: "pending" })).toHaveLength(5);
    expect(asked).toEqual([]);
  });

  it("does not let a pretend project's newer rows push the operator's own off a full page of the history", async () => {
    const own = [];
    for (let i = 0; i < 3; i += 1) {
      own.push((await askOperator({ question: `Own ${i}?`, source: REAL })).requestId);
    }
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(START + (i + 1) * 1000);
      await askOperator({ question: `Pretend ${i}?`, source: PRETEND });
    }
    expect(
      listOperatorRequests({ limit: 3 })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual(own.toSorted());
  });
});

describe("when the config cannot be read, the operator's own asks and lists go on", () => {
  const broken = {
    config: () => {
      throw new Error("the config is unreadable");
    },
    projectOfChat: () => PRETEND_CHAT,
  };

  beforeEach(() => {
    setOperatorPretendOrigin((source) => pretendOriginOf(source, broken));
  });

  it("raises a real question, to the channels its urgency routes to", async () => {
    const asked = await askOperator({ question: "Ship it?", source: REAL });
    expect(sends).toHaveLength(1);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
    expect(getOperatorRequest(asked.requestId)?.channels).toContain("telegram");
  });

  it("lists every request, as it would with nothing pretend", async () => {
    const real = await askOperator({ question: "Real?", source: REAL });
    const other = await askOperator({ question: "Other?", source: PRETEND });
    expect(
      listOperatorRequests({ status: "pending" })
        .map((entry) => entry.id)
        .toSorted(),
    ).toEqual([real.requestId, other.requestId].toSorted());
    expect(await listedByTheRpc({ status: "pending" })).toHaveLength(2);
  });
});
