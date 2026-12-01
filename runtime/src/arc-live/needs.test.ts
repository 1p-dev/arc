import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  askOperator,
  cancelOperatorRequest,
  explainOperatorRequest,
  listOperatorRequests,
  notifyOperator,
} from "../channels/operator/registry.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { buildNeedItems } from "./needs.js";
import { inboxRequest, KEYS, ROWS } from "./rpc.test-helpers.js";

/**
 * `buildNeedItems`: which of the inbox's requests are questions in this arc.
 * Over the real registry's own rows as well as hand-made ones, so the fields
 * it reads are the ones the inbox stores (options, `expectReply`, context).
 */

describe("the questions of an arc", () => {
  it("reads no token, no answer and no channel list into an item", () => {
    const { items } = buildNeedItems({ rows: ROWS, requests: [inboxRequest()], limit: 10 });
    expect(Object.keys(items[0] ?? {}).toSorted()).toEqual(
      [
        "context",
        "deadline",
        "divisionId",
        "divisionName",
        "id",
        "label",
        "options",
        "question",
        "since",
        "sessionKey",
        "urgency",
      ].toSorted(),
    );
  });

  it("reads a blank context as none, and gives a chat that is in no division no division", () => {
    const { items } = buildNeedItems({
      rows: ROWS,
      requests: [inboxRequest({ context: "   ", source: { kind: "agent", agentId: "main", sessionKey: KEYS.main } })],
      limit: 10,
    });
    expect(items[0]).toMatchObject({ context: null, divisionId: null, divisionName: null });
  });

  it("keeps the order of the asking when two questions share a moment, by id", () => {
    const same = "2026-11-24T10:00:00.000Z";
    const { items } = buildNeedItems({
      rows: ROWS,
      requests: [inboxRequest({ id: "b", createdAt: same }), inboxRequest({ id: "a", createdAt: same })],
      limit: 10,
    });
    expect(items.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("names the asking chat as the tree does, whatever the case the request kept", () => {
    const { items } = buildNeedItems({
      rows: ROWS,
      requests: [inboxRequest({ source: { kind: "agent", agentId: "main", sessionKey: KEYS.w1.toUpperCase() } })],
      limit: 10,
    });
    expect(items.map((item) => item.sessionKey)).toEqual([KEYS.w1]);
  });

  it("does not take a key that only looks like one in the arc for it", () => {
    const { items } = buildNeedItems({
      rows: ROWS,
      requests: [inboxRequest({ source: { kind: "agent", agentId: "main", sessionKey: `${KEYS.w1}-2` } })],
      limit: 10,
    });
    expect(items).toEqual([]);
  });
});

describe("over the inbox's own rows", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });

  it("lists a pending question with its choices and context, and nothing else the inbox holds", async () => {
    const source = { kind: "agent" as const, agentId: "main", sessionKey: KEYS.w1 };
    await askOperator({
      question: "Which database?",
      context: "I recommend SQLite. With no answer I keep SQLite.",
      options: ["SQLite", "Postgres"],
      urgency: "critical",
      reason: "Schema generation is blocked on the database choice.",
      source,
    });
    const settled = await askOperator({ question: "Already settled?", source });
    await cancelOperatorRequest({ requestId: settled.requestId, reason: "dismissed_by_operator" });
    await notifyOperator({ message: "build done", source });
    await askOperator({ question: "Look", source, action: { kind: "open_path", path: "/x" } });
    await askOperator({ question: "A flow", source: { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" } });

    const { items } = buildNeedItems({
      rows: ROWS,
      requests: listOperatorRequests({ status: "pending", limit: 50 }),
      limit: 10,
    });
    expect(items).toEqual([
      expect.objectContaining({
        question: "Which database?",
        context: "I recommend SQLite. With no answer I keep SQLite.",
        options: ["SQLite", "Postgres"],
        urgency: "urgent",
        reason: "Schema generation is blocked on the database choice.",
        sessionKey: KEYS.w1,
        label: "login-form",
        deadline: expect.any(Number),
      }),
    ]);
  });

  it("answers the asker's recommendation as the inbox filed it, and none for a question without one", async () => {
    const source = { kind: "agent" as const, agentId: "main", sessionKey: KEYS.w1 };
    await askOperator({
      question: "Which database?",
      options: ["SQLite", "Postgres"],
      recommendation: " sqlite ",
      source,
    });
    await askOperator({ question: "Ship it?", source });

    const { items } = buildNeedItems({
      rows: ROWS,
      requests: listOperatorRequests({ status: "pending", limit: 50 }),
      limit: 10,
    });
    const byQuestion = new Map(items.map((item) => [item.question, item]));
    expect(byQuestion.get("Which database?")?.recommendation).toBe("SQLite");
    expect(byQuestion.get("Ship it?")).not.toHaveProperty("recommendation");
  });

  // Frank, 26 Nov 2026: the card says the operator asked for an explanation.
  it('answers when "Explain more" was last pressed, in ms, and nothing for a question not explained', async () => {
    const source = { kind: "agent" as const, agentId: "main", sessionKey: KEYS.w1 };
    const pressed = await askOperator({ question: "Which database?", source });
    await askOperator({ question: "Ship it?", source });
    expect(await explainOperatorRequest({ requestId: pressed.requestId, via: "in-app" })).toEqual({
      ok: true,
      explained: true,
    });

    const requests = listOperatorRequests({ status: "pending", limit: 50 });
    const stamped = requests.find((request) => request.id === pressed.requestId)?.explainRequestedAt;
    const { items } = buildNeedItems({ rows: ROWS, requests, limit: 10 });
    const byQuestion = new Map(items.map((item) => [item.question, item]));
    expect(stamped).toEqual(expect.any(String));
    expect(byQuestion.get("Which database?")?.explainRequestedAt).toBe(Date.parse(stamped ?? ""));
    expect(byQuestion.get("Ship it?")).not.toHaveProperty("explainRequestedAt");
  });
});
