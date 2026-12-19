/**
 * The hydrated judge's calls: one Jev call a group, parts in parallel when a
 * group outgrows one, one chat prompt a group, the helper chosen once. The
 * judge service and the chat completion are doubled; everything else is real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  judge: vi.fn(),
  prepareJudgeTarget: vi.fn(),
  completeSimpleText: vi.fn(),
}));

vi.mock("../../judge/service.js", () => ({
  judge: doubles.judge,
  prepareJudgeTarget: doubles.prepareJudgeTarget,
}));
vi.mock("../../agents/simple-completion.js", () => ({ completeSimpleText: doubles.completeSimpleText }));

import { useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { HelperChoice } from "../../agents/routing/helper-model.js";
import { effectiveTurnUseContext, runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { JudgementQuestions } from "../../canon/judgement-contract.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { JudgementError } from "../../judge/types.js";
import type { Candidate, CandidateKind } from "../context-search-candidates.js";
import { assignCandidateKeys, type KeyedCandidate } from "../context-search-rankers.js";
import { HYDRATE_READER } from "./judge.js";
import { createHydratedJudge, type HydratedJudgeLog } from "./judge.runtime.js";
import type { HydrateGroup } from "./plan.js";

useFixtureCatalogue();

const CONFIG = {} as PlayerOneConfig;
const clock = { now: 0 };
const ctx = { agentId: "main", config: CONFIG, agentDir: "/agents/main", now: () => clock.now };
const JEV: HelperChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
const CHAT: HelperChoice = { kind: "chat", provider: "anthropic", model: "claude-cheap", step: "fast" };

function candidate(kind: CandidateKind, id: string, text: string, sizeBytes?: number): Candidate {
  return {
    kind,
    id,
    label: id,
    text,
    source: "test",
    sources: ["test"],
    budgetSource: "test",
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

function grouped(group: HydrateGroup, candidates: readonly Candidate[]): KeyedCandidate[] {
  return assignCandidateKeys(candidates).map(({ key, candidate: c }) => ({ key: `${group}-${key}`, candidate: c }));
}

/** Jev's double: every question answered 0.8, at the latency given. */
function answerAll(latencyMs = 400) {
  return async ({ questions }: { questions: JudgementQuestions }) => ({
    provider: "typesafe",
    model: "jev-1.13.0",
    answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { type: "noul", noul: 0.8 }])),
    usage: { inputTokens: 1000, outputTokens: 2 },
    latencyMs,
  });
}

const chooser = (choice: HelperChoice | null) => ({
  chooseRanker: vi.fn(() => choice),
  noRankerReason: () => "none here",
});

const PREPARED_STUB = { target: { provider: "typesafe", model: "jev-1.13.0" } };

beforeEach(() => {
  clock.now = 0;
  doubles.judge.mockReset();
  doubles.prepareJudgeTarget.mockReset().mockResolvedValue(PREPARED_STUB);
  doubles.completeSimpleText.mockReset();
});

describe("the hydrated judge on Jev", () => {
  it("asks one call for a small group, framed and sized, and scores under the group's keys", async () => {
    doubles.judge.mockImplementation(answerAll());
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot", 12_345)]);
    const run = await createHydratedJudge(ctx, chooser(JEV))("skills", "the brief", keyed);
    expect(run).toEqual({
      ok: true,
      scores: new Map([["skills-c01", 0.8]]),
      model: "jev-1.13.0",
      latencyMs: 400,
      inputTokens: 1000,
      outputTokens: 2,
    });
    expect(doubles.judge).toHaveBeenCalledTimes(1);
    expect(doubles.prepareJudgeTarget).toHaveBeenCalledTimes(1);
    const call = doubles.judge.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      state: { brief: "the brief" },
      model: "typesafe/jev-1.13.0",
      cfg: CONFIG,
      agentDir: "/agents/main",
      deadlineMs: 3000,
      prepared: PREPARED_STUB,
    });
    expect(call.questions.c01.instructions).toContain(HYDRATE_READER);
    expect(call.questions.c01.instructions).toContain("at a cost of about 12 kB of its context");
  });

  it("splits a large memory group into parallel calls and merges them, the latency the longest", async () => {
    let calls = 0;
    doubles.judge.mockImplementation(async (params: { questions: JudgementQuestions }) => {
      calls += 1;
      return answerAll(calls === 1 ? 900 : 500)(params);
    });
    const notes = Array.from({ length: 40 }, (_, i) => candidate("memory", `note-${i}`, "n".repeat(1_000)));
    const keyed = grouped("memory", notes);
    const run = await createHydratedJudge(ctx, chooser(JEV))("memory", "the brief", keyed);
    expect(doubles.judge).toHaveBeenCalledTimes(2);
    const sizes = doubles.judge.mock.calls.map((c) => Object.keys(c[0].questions).length);
    expect(sizes).toEqual([20, 20]);
    expect(run.ok).toBe(true);
    if (run.ok) {
      expect([...run.scores.keys()]).toEqual(keyed.map(({ key }) => key));
      expect(run.latencyMs).toBe(900);
      expect(run.inputTokens).toBe(2000);
    }
  });

  it("keeps the parts that answered when one fails, and logs counts, never a candidate's text", async () => {
    doubles.judge
      .mockImplementationOnce(async () => {
        throw new Error("the judgment call did not finish in time");
      })
      .mockImplementationOnce(answerAll());
    const secret = "n".repeat(990) + "SECRET-NOTE";
    const notes = Array.from({ length: 40 }, (_, i) => candidate("memory", `note-${i}`, secret));
    const keyed = grouped("memory", notes);
    const log = vi.fn<(entry: HydratedJudgeLog) => void>();
    const run = await createHydratedJudge(ctx, chooser(JEV), { log })("memory", "the brief", keyed);
    expect(run.ok).toBe(true);
    if (run.ok) {
      expect(run.scores.size).toBe(20);
    }
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toEqual({
      group: "memory",
      parts: 2,
      failedParts: 1,
      reason: "the judgment call did not finish in time",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET-NOTE");
  });

  it("fails the group with the reason when every part fails, and leaves the log to the search", async () => {
    doubles.judge.mockRejectedValue(new Error("not connected"));
    const log = vi.fn();
    const keyed = grouped("tools", [candidate("tool", "exec", "exec: run a command")]);
    const run = await createHydratedJudge(ctx, chooser(JEV), { log })("tools", "b", keyed);
    expect(run).toMatchObject({ ok: false, reason: "not connected" });
    expect(log).not.toHaveBeenCalled();
  });

  it("fails over from an out-of-credits automatic decision model to the chat ranker", async () => {
    doubles.judge.mockRejectedValue(
      new JudgementError(
        "account",
        "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
        402,
        { billing: true },
      ),
    );
    doubles.completeSimpleText.mockResolvedValue('{"c01": 0.92}');
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
    const run = await createHydratedJudge(ctx, {
      ...chooser(JEV),
      chooseChatFallback: () => CHAT,
    })("skills", "the brief", keyed);
    expect(doubles.completeSimpleText).toHaveBeenCalledTimes(1);
    expect(run).toMatchObject({
      ok: true,
      kind: "chat",
      model: "claude-cheap",
      scores: new Map([["skills-c01", 0.92]]),
    });
  });

  it("does not fail over a rule-pinned decision model to the chat ranker, and names out-of-credits in plain words", async () => {
    doubles.judge.mockRejectedValue(
      new JudgementError(
        "account",
        "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
        402,
        { billing: true },
      ),
    );
    const ruleChoice: HelperChoice = {
      kind: "judgement",
      provider: "typesafe",
      model: "jev-1.13.0",
      step: "rule",
      ruleId: "pin-jev",
    };
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
    const run = await createHydratedJudge(ctx, {
      ...chooser(ruleChoice),
      chooseChatFallback: () => CHAT,
    })("skills", "the brief", keyed);
    expect(doubles.completeSimpleText).not.toHaveBeenCalled();
    expect(run).toMatchObject({
      ok: false,
      reason: "the decision model's account is out of credits",
    });
  });

  it("does not fail over a rule-pinned decision model to chat when target preparation fails", async () => {
    doubles.prepareJudgeTarget.mockRejectedValue(
      new JudgementError("not_connected", "no usable credential for typesafe"),
    );
    const ruleChoice: HelperChoice = {
      kind: "judgement",
      provider: "typesafe",
      model: "jev-1.13.0",
      step: "rule",
      ruleId: "pin-jev",
    };
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
    const run = await createHydratedJudge(ctx, {
      ...chooser(ruleChoice),
      chooseChatFallback: () => CHAT,
    })("skills", "the brief", keyed);
    expect(doubles.completeSimpleText).not.toHaveBeenCalled();
    expect(run).toMatchObject({ ok: false, reason: "no usable credential for typesafe" });
  });

  it("does not fail over to the chat ranker on an invalid_request error from the decision model", async () => {
    doubles.judge.mockRejectedValue(new JudgementError("invalid_request", "request too large", 400));
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
    const run = await createHydratedJudge(ctx, {
      ...chooser(JEV),
      chooseChatFallback: () => CHAT,
    })("skills", "the brief", keyed);
    expect(doubles.completeSimpleText).not.toHaveBeenCalled();
    expect(run).toMatchObject({ ok: false, reason: "request too large" });
  });
});

describe("the hydrated judge on a chat model", () => {
  it("sends one prompt a group under fresh keys and maps the answer back", async () => {
    doubles.completeSimpleText.mockImplementation(
      async (params: { onUsage?: (u: { input: number; output: number }) => void }) => {
        params.onUsage?.({ input: 800, output: 12 });
        clock.now += 2000;
        return '{"c02": 0.9}';
      },
    );
    const keyed = grouped("skills", [
      candidate("skill", "a", "a: one skill"),
      candidate("skill", "b", "b: another", 4_200),
    ]);
    const run = await createHydratedJudge(ctx, chooser(CHAT))("skills", "the brief", keyed);
    expect(run).toMatchObject({
      ok: true,
      scores: new Map([["skills-c02", 0.9]]),
      model: "claude-cheap",
      latencyMs: 2000,
      inputTokens: 800,
      outputTokens: 12,
    });
    expect(doubles.completeSimpleText).toHaveBeenCalledTimes(1);
    const params = doubles.completeSimpleText.mock.calls[0]?.[0];
    expect(params).toMatchObject({ modelRef: { provider: "anthropic", model: "claude-cheap" }, timeoutMs: 10000 });
    expect(params.message).toContain("preparing itself to do it");
    expect(params.message).toMatch(/c02 skill\s+\[about 4 kB\] b: another/);
    expect(params.message).not.toContain("skills-c01");
  });
});

describe("the helper", () => {
  it("is chosen once for every group of the call", async () => {
    doubles.judge.mockImplementation(answerAll());
    const ranker = chooser(JEV);
    const judgeGroup = createHydratedJudge(ctx, ranker);
    await Promise.all([
      judgeGroup("skills", "b", grouped("skills", [candidate("skill", "s", "s: a skill")])),
      judgeGroup("tools", "b", grouped("tools", [candidate("tool", "t", "t: a tool")])),
    ]);
    expect(ranker.chooseRanker).toHaveBeenCalledTimes(1);
    expect(doubles.prepareJudgeTarget).toHaveBeenCalledTimes(1);
  });

  it("prepares target access once and yields between parallel part dispatches", async () => {
    const events: string[] = [];
    let partIdx = 0;
    doubles.judge.mockImplementation(async (params: { questions: JudgementQuestions; prepared?: unknown }) => {
      partIdx += 1;
      const idx = partIdx;
      expect(params.prepared).toBe(PREPARED_STUB);
      events.push(`dispatch-${idx}`);
      if (idx === 1) {
        setImmediate(() => events.push("yield-tick"));
      }
      return answerAll(100)(params);
    });
    const notes = Array.from({ length: 40 }, (_, i) => candidate("memory", `note-${i}`, "n".repeat(1_000)));
    const keyed = grouped("memory", notes);
    const run = await createHydratedJudge(ctx, chooser(JEV))("memory", "the brief", keyed);
    expect(run.ok).toBe(true);
    expect(doubles.prepareJudgeTarget).toHaveBeenCalledTimes(1);
    expect(doubles.judge).toHaveBeenCalledTimes(2);
    expect(events).toEqual(["dispatch-1", "yield-tick", "dispatch-2"]);
  });

  it("returns the prepare failure reason without calling judge when target preparation fails", async () => {
    doubles.prepareJudgeTarget.mockRejectedValue(new Error("no decision model provider is connected"));
    const run = await createHydratedJudge(ctx, chooser(JEV))(
      "skills",
      "b",
      grouped("skills", [candidate("skill", "s", "s: a skill")]),
    );
    expect(run).toMatchObject({ ok: false, reason: "no decision model provider is connected" });
    expect(doubles.judge).not.toHaveBeenCalled();
  });

  it("bounds prepareJudgeTarget with the judge deadline so a stalled credential lookup cannot hang", async () => {
    vi.useFakeTimers();
    try {
      doubles.prepareJudgeTarget.mockImplementation(() => new Promise(() => {}));
      const pending = createHydratedJudge(ctx, chooser(JEV))(
        "skills",
        "b",
        grouped("skills", [candidate("skill", "s", "s: a skill")]),
      );
      await vi.advanceTimersByTimeAsync(4_000);
      const run = await pending;
      expect(run).toMatchObject({ ok: false });
      expect(run.ok ? "" : run.reason).toContain("did not answer within");
      expect(doubles.judge).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails every group with the chooser's reason when there is none", async () => {
    const run = await createHydratedJudge(ctx, chooser(null))(
      "skills",
      "b",
      grouped("skills", [candidate("skill", "s", "s")]),
    );
    expect(run).toEqual({ ok: false, reason: "none here", latencyMs: 0 });
    expect(doubles.judge).not.toHaveBeenCalled();
  });
});

describe("the hydrated judge pays from the chat's account pool", () => {
  it("prepares and judges in the pool the context names, when no run carries one", async () => {
    const pools: Array<[string, string | undefined]> = [];
    doubles.prepareJudgeTarget.mockImplementation(async () => {
      pools.push(["prepare", effectiveTurnUseContext(undefined).poolId]);
      return PREPARED_STUB;
    });
    doubles.judge.mockImplementation(async (params: { questions: JudgementQuestions }) => {
      pools.push(["judge", effectiveTurnUseContext(undefined).poolId]);
      return answerAll()(params);
    });
    const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
    await createHydratedJudge({ ...ctx, poolId: "g1" }, chooser(JEV))("skills", "the brief", keyed);
    expect(pools).toEqual([
      ["prepare", "g1"],
      ["judge", "g1"],
    ]);
  });

  it("keeps the run's own pool, Default included, whatever the context names", async () => {
    for (const [scoped, named] of [
      ["default", "g1"],
      ["g1", "default"],
    ] as const) {
      const pools: Array<string | undefined> = [];
      doubles.judge.mockImplementation(async (params: { questions: JudgementQuestions }) => {
        pools.push(effectiveTurnUseContext(undefined).poolId);
        return answerAll()(params);
      });
      const keyed = grouped("skills", [candidate("skill", "telegram-connect", "telegram-connect: a bot")]);
      await runInTurnUseScope({ unattended: false, outside: false, poolId: scoped }, () =>
        createHydratedJudge({ ...ctx, poolId: named }, chooser(JEV))("skills", "the brief", keyed),
      );
      expect(pools).toEqual([scoped]);
    }
  });
});
