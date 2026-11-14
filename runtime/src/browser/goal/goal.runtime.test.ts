/**
 * The goal loop's side call: only a decision model answers, the one chosen is
 * pinned for the call, and a refusal always points to `steps`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  jobs: [] as unknown[],
  choice: null as null | Record<string, unknown>,
  reason: undefined as string | undefined,
  judge: vi.fn(),
  logged: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../agents/routing/helper-model.runtime.js", () => ({
  createHelperModelChooser: (_ctx: unknown, job: unknown) => {
    doubles.jobs.push(job);
    return { choose: () => doubles.choice, noModelReason: () => doubles.reason };
  },
}));
vi.mock("../../judge/service.js", () => ({ judge: doubles.judge }));
vi.mock("../../logging/tagged-log.js", () => ({
  getTaggedLogger: () => ({ info: (fields: Record<string, unknown>) => doubles.logged.push(fields) }),
}));

import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { logGoal, openGoalJudge } from "./goal.runtime.js";

const CTX = { agentId: "main", sessionKey: "agent:main:aa:one" };

beforeEach(() => {
  doubles.jobs.length = 0;
  doubles.logged.length = 0;
  doubles.choice = null;
  doubles.reason = undefined;
  doubles.judge.mockReset();
});

describe("a decision model for one goal call", () => {
  it("refuses with no turn behind the call, and points to steps", () => {
    expect(openGoalJudge(null)).toMatchObject({ refused: expect.stringContaining("steps") });
  });

  it("refuses a sandboxed agent, whose pages never go to a decision model", () => {
    const judge = openGoalJudge({ ...CTX, jailed: true });
    expect(judge).toMatchObject({ refused: expect.stringContaining("sandboxed") });
    expect(doubles.jobs).toEqual([]);
  });

  it("refuses when no model is connected, with the account's reason when there is one", () => {
    doubles.reason = "the account has terms that rule out background use";
    expect(openGoalJudge(CTX)).toMatchObject({ refused: expect.stringContaining("background use") });
    expect(doubles.jobs).toEqual([{ scope: BROWSER_LOCATE_ROUTING_SCOPE, label: "browser goal", judgement: true }]);
    expect(openGoalJudge(CTX)).toMatchObject({ refused: expect.stringContaining("steps") });
  });

  it("refuses a chat model, whose probabilities are not calibrated", () => {
    doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
    expect(openGoalJudge(CTX)).toMatchObject({ refused: expect.stringMatching(/chat model.*steps/) });
  });

  it("asks the judgement model it chose, pinned as provider/model, with no chat fallback", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    doubles.judge.mockResolvedValue({ provider: "typesafe", model: "jev-1.13.0", answers: {}, latencyMs: 200 });
    const judge = openGoalJudge(CTX);
    if ("refused" in judge) {
      throw new Error(judge.refused);
    }
    expect(judge.model).toBe("typesafe/jev-1.13.0");
    await judge.ask({ state: { page: {} }, questions: {} });
    const sent = doubles.judge.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ model: "typesafe/jev-1.13.0" });
    expect(sent.chatFallback).toBeUndefined();
  });
});

describe("the log line", () => {
  it("has counts and timings, and none of the goal, the values or the page", () => {
    logGoal(
      CTX,
      {
        stop: "done",
        detail: "SECRET-DETAIL",
        steps: ['typed value "password"'],
        rounds: 3,
        calls: 5,
        actions: 3,
        pageChanges: 1,
        ms: 900,
        url: "https://shop.example/SECRET-PATH",
        partial: false,
        recoveries: 0,
        askMs: [],
      },
      "typesafe/jev-1.13.0",
    );
    expect(doubles.logged).toEqual([
      expect.objectContaining({
        evt: "browser-goal",
        stop: "done",
        rounds: 3,
        calls: 5,
        actions: 3,
        pages: 1,
        ms: 900,
      }),
    ]);
    expect(JSON.stringify(doubles.logged)).not.toMatch(/SECRET|password/);
  });
});
