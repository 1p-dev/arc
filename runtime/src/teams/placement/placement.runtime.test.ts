/**
 * The placement service: which route decides, each route's floor, the General
 * fallback, and what the outcome names (private-repo/1p/plans/teams/
 * PLAN.md, "Placing work"). The model choice, the decision model and the chat
 * route are stood in for at the service's deps, as the ranking tests stand in
 * for theirs; who is considered is `scope.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../judge/service.js", () => ({ judge: vi.fn(), resolveJudgementTarget: vi.fn() }));
vi.mock("../../agents/simple-completion.js", () => ({ completeSimpleText: vi.fn() }));

import type { PlayerOneConfig } from "../../config/config.js";
import { PLACEMENT_MIN_FIT } from "./decide.js";
import { PLACEMENT_DEADLINE_MS, placeWork, type PlacementDeps } from "./placement.runtime.js";
import { chooserOf, judgeOf, LEGAL, OPS, PROJECT_AGENTS, teamOf, testAgents } from "./placement.test-helpers.js";
import type { PlacementRequest } from "./types.js";

const CONFIG = {} as PlayerOneConfig;
const LEGAL_REF = { id: LEGAL.id, name: "Legal" };

function request(extra: Partial<PlacementRequest> = {}): PlacementRequest {
  return {
    brief: { title: "Contract review", description: "Check an NDA.", message: "Review the attached NDA for risks." },
    teams: [LEGAL, OPS],
    callerAgentId: "main",
    chatTeamId: LEGAL.id,
    projectAgents: PROJECT_AGENTS,
    model: { agentId: "main", config: CONFIG, agentDir: "/agents/main" },
    ...extra,
  };
}

function deps(extra: Partial<PlacementDeps> = {}): PlacementDeps {
  return {
    chooser: () => chooserOf("judgement"),
    judge: vi.fn(judgeOf({ lex: 0.9, opal: 0.3 })),
    runChat: vi.fn(async () => {
      throw new Error("the chat route is not asked in this test");
    }) as never,
    agents: testAgents,
    ...extra,
  };
}

/** A chat route that answers `reply` from the first entry of the chain. */
function chatAnswering(reply: string) {
  return vi.fn(
    async (
      _ctx: unknown,
      choice: { provider: string; model: string },
      opts: { message: string; deadlineMs: number; read: (text: string) => unknown },
    ) => ({ ok: true, value: opts.read(reply), provider: choice.provider, model: choice.model, latencyMs: 9 }),
  );
}

describe("the decision model places the work", () => {
  it("on the best fit at or above its floor, from its team, as its role there, and names who came next", async () => {
    const judge = vi.fn(judgeOf({ lex: 0.9, opal: 0.3 }));
    const answer = await placeWork(request(), deps({ judge }));

    expect(answer).toEqual({
      ok: true,
      outcome: {
        scope: expect.objectContaining({ among: "team", teams: [LEGAL_REF] }),
        chosen: { agentId: "lex", team: LEGAL_REF, role: "reviewer", fit: 0.9 },
        decidedBy: "decision model",
        model: "typesafe/jev-1.13.0",
        next: [{ agentId: "opal", team: LEGAL_REF, role: "worker", fit: 0.3 }],
      },
    });
    const call = judge.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      model: "typesafe/jev-1.13.0",
      cfg: CONFIG,
      agentDir: "/agents/main",
      deadlineMs: PLACEMENT_DEADLINE_MS.judgement,
    });
    // The brief is what the call carries: its title, its description and its message.
    expect(call?.state).toEqual({
      brief: "Title: Contract review\nWhat it is for: Check an NDA.\nReview the attached NDA for risks.",
    });
    // One yes-or-no per candidate, reading its role, title and notes in the team.
    expect(Object.values(call?.questions ?? {}).map((question) => question.type)).toEqual(["noul", "noul"]);
    expect(JSON.stringify(call?.questions)).toContain(
      'LEX (agent lex), reviewer in team Legal, titled \\"Legal reviewer\\". Reviews contracts and NDAs.',
    );
  });
});

describe("a chat model places the work when no decision model is connected", () => {
  it("from one short prompt, read as the ranker reads its answer", async () => {
    const runChat = chatAnswering('{"c01": 0.2, "c02": 0.8}');
    const judge = vi.fn();
    const answer = await placeWork(
      request(),
      deps({ chooser: () => chooserOf("chat"), runChat: runChat as never, judge: judge as never }),
    );

    expect(answer).toMatchObject({
      ok: true,
      outcome: {
        chosen: { agentId: "opal", team: LEGAL_REF, role: "worker", fit: 0.8 },
        decidedBy: "chat model",
        model: "anthropic/claude-haiku",
        next: [{ agentId: "lex", fit: 0.2 }],
      },
    });
    expect(judge).not.toHaveBeenCalled();
    const opts = runChat.mock.calls[0]?.[2];
    expect(opts?.deadlineMs).toBe(PLACEMENT_DEADLINE_MS.chat);
    expect(opts?.message).toContain("c01 LEX (agent lex), reviewer in team Legal");
    expect(opts?.message).toContain("c02 OPAL (agent opal), worker in team Legal.");
    expect(opts?.message).toContain("Review the attached NDA for risks.");
  });
});

describe("each route has its own floor for a clear fit", () => {
  it(`a decision model's ${PLACEMENT_MIN_FIT.judgement} places, where a chat model needs ${PLACEMENT_MIN_FIT.chat}`, async () => {
    const fit = (PLACEMENT_MIN_FIT.judgement + PLACEMENT_MIN_FIT.chat) / 2;
    const decided = await placeWork(request(), deps({ judge: vi.fn(judgeOf({ lex: fit, opal: 0.1 })) }));
    expect(decided).toMatchObject({ outcome: { chosen: { agentId: "lex" }, decidedBy: "decision model" } });

    const chatted = await placeWork(
      request(),
      deps({ chooser: () => chooserOf("chat"), runChat: chatAnswering(`{"c01": ${fit}, "c02": 0.1}`) as never }),
    );
    expect(chatted).toMatchObject({ outcome: { chosen: { agentId: "general" }, decidedBy: "fallback" } });
  });
});

describe("no clear fit goes to General", () => {
  it("which is chosen as the fallback, and the outcome lists the closest", async () => {
    const answer = await placeWork(request(), deps({ judge: vi.fn(judgeOf({ lex: 0.3, opal: 0.2 })) }));

    expect(answer).toEqual({
      ok: true,
      outcome: {
        scope: expect.objectContaining({ among: "team" }),
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        model: "typesafe/jev-1.13.0",
        next: [
          { agentId: "lex", team: LEGAL_REF, role: "reviewer", fit: 0.3 },
          { agentId: "opal", team: LEGAL_REF, role: "worker", fit: 0.2 },
        ],
        fallback: { reason: "no-fit" },
      },
    });
  });

  it("and with no General in the project no one is chosen, and the closest are still named", async () => {
    const withoutGeneral = new Set([...PROJECT_AGENTS].filter((agentId) => agentId !== "general"));
    const answer = await placeWork(
      request({ projectAgents: withoutGeneral }),
      deps({ judge: vi.fn(judgeOf({ lex: 0.3 })) }),
    );

    expect(answer.ok && answer.outcome.chosen).toBeUndefined();
    expect(answer).toMatchObject({
      outcome: {
        decidedBy: "fallback",
        fallback: { reason: "no-fit" },
        next: [
          { agentId: "lex", fit: 0.3 },
          { agentId: "opal", fit: 0.1 },
        ],
      },
    });
  });

  it("and an answer that scored no one names no closest, and says no one was scored", async () => {
    const answer = await placeWork(
      request(),
      deps({ chooser: () => chooserOf("chat"), runChat: chatAnswering("{}") as never }),
    );

    expect(answer).toEqual({
      ok: true,
      outcome: {
        scope: expect.objectContaining({ among: "team" }),
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        model: "anthropic/claude-haiku",
        next: [],
        fallback: { reason: "not-scored" },
      },
    });
  });

  it("but never when General is the caller", async () => {
    const answer = await placeWork(
      request({ callerAgentId: "general", chatTeamId: LEGAL.id }),
      deps({ judge: vi.fn(judgeOf({})) }),
    );
    expect(answer.ok && answer.outcome.chosen).toBeUndefined();
  });

  it("when there is no one to consider, without asking a model", async () => {
    const solo = teamOf("0a1b2c3d-0000-4000-8000-0000000000ff", "Solo", [{ agentId: "main" }, { agentId: "jailed" }]);
    const judge = vi.fn();
    const answer = await placeWork(request({ teams: [solo], chatTeamId: solo.id }), deps({ judge: judge as never }));

    expect(answer).toMatchObject({
      outcome: { chosen: { agentId: "general" }, decidedBy: "fallback", fallback: { reason: "no-candidates" } },
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it("when no model can be asked, or the one asked fails, with the reason", async () => {
    const none = await placeWork(
      request(),
      deps({ chooser: () => chooserOf(null, "no account allows background use") }),
    );
    expect(none).toMatchObject({
      outcome: {
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        fallback: { reason: "not-asked", detail: "no account allows background use" },
      },
    });

    const failed = await placeWork(
      request(),
      deps({
        judge: vi.fn(async () => {
          throw new Error("the judgment call did not finish in time");
        }),
      }),
    );
    expect(failed).toMatchObject({
      outcome: { fallback: { reason: "not-asked", detail: "the judgment call did not finish in time" } },
    });
  });
});

describe("a tie, and a single candidate", () => {
  it("a tie goes to the one considered first, by its place in the team, and the other comes next at the same fit", async () => {
    const tie = judgeOf({ lex: 0.8, opal: 0.8 });
    const asListed = await placeWork(request(), deps({ judge: vi.fn(tie) }));
    expect(asListed).toMatchObject({
      outcome: { chosen: { agentId: "lex", fit: 0.8 }, next: [{ agentId: "opal", fit: 0.8 }] },
    });

    // The same two, the other way round in the team: the order decides, not the id.
    const reversed = teamOf(LEGAL.id, "Legal", [
      { agentId: "main", role: "manager" },
      { agentId: "opal", role: "worker" },
      { agentId: "lex", role: "reviewer" },
    ]);
    const swapped = await placeWork(request({ teams: [reversed] }), deps({ judge: vi.fn(tie) }));
    expect(swapped).toMatchObject({
      outcome: { chosen: { agentId: "opal", fit: 0.8 }, next: [{ agentId: "lex", fit: 0.8 }] },
    });
  });

  it("a single candidate is chosen when it fits, with no one next, and is the closest when it does not", async () => {
    const solo = teamOf("0a1b2c3d-0000-4000-8000-0000000000fe", "Solo", [
      { agentId: "main" },
      { agentId: "opal", role: "worker" },
    ]);
    const soloRef = { id: solo.id, name: "Solo" };
    const fits = await placeWork(
      request({ teams: [solo], chatTeamId: solo.id }),
      deps({ judge: vi.fn(judgeOf({ opal: 0.7 })) }),
    );
    expect(fits).toEqual({
      ok: true,
      outcome: {
        scope: expect.objectContaining({ teams: [soloRef] }),
        chosen: { agentId: "opal", team: soloRef, role: "worker", fit: 0.7 },
        decidedBy: "decision model",
        model: "typesafe/jev-1.13.0",
        next: [],
      },
    });

    const short = await placeWork(
      request({ teams: [solo], chatTeamId: solo.id }),
      deps({ judge: vi.fn(judgeOf({ opal: 0.2 })) }),
    );
    expect(short).toMatchObject({
      outcome: {
        chosen: { agentId: "general" },
        next: [{ agentId: "opal", fit: 0.2 }],
        fallback: { reason: "no-fit" },
      },
    });
  });
});

describe("a failure is an answer, never a throw", () => {
  it("before whom to consider is known: a refusal with a sentence", async () => {
    const answer = await placeWork(
      request(),
      deps({
        agents: () => {
          throw new Error("the registry could not be read");
        },
      }),
    );
    expect(answer).toEqual({
      ok: false,
      message:
        "Placement could not read who to consider (the registry could not be read). Name the agent with agentId to start one. No session was created.",
    });
  });

  it("after it: General, with the reason", async () => {
    const answer = await placeWork(
      request(),
      deps({
        chooser: () => {
          throw new Error("the routing table could not be read");
        },
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      outcome: {
        chosen: { agentId: "general" },
        decidedBy: "fallback",
        fallback: { reason: "not-asked", detail: "the routing table could not be read" },
      },
    });
  });
});

describe("placement never widens the search by itself", () => {
  it("asks only about the scope's members, and names the wider choice for the caller to make", async () => {
    const judge = vi.fn(judgeOf({ dot: 0.95 }));
    const answer = await placeWork(request(), deps({ judge }));

    // dot, in Ops, would fit; it is not in this chat's team, so it is not asked about.
    expect(JSON.stringify(judge.mock.calls[0]?.[0].questions)).not.toContain("agent dot");
    expect(answer).toMatchObject({
      outcome: { chosen: { agentId: "general" }, scope: { among: "team", wider: ["my_teams", "any"] } },
    });
  });
});

describe("placement never chooses", () => {
  it("an agent the caller may not start, the caller, or a member outside the project, which it names", async () => {
    const judge = vi.fn(judgeOf({ lex: 0.99, opal: 0.9, ana: 0.99, main: 0.99 }));
    const answer = await placeWork(request({ mayStart: (agentId) => agentId !== "lex" }), deps({ judge }));

    expect(answer).toMatchObject({
      outcome: {
        chosen: { agentId: "opal" },
        next: [],
        scope: { notInProject: [{ agentId: "ana", team: LEGAL_REF }] },
      },
    });
  });
});

describe("a request that names no team", () => {
  it("is refused with the sentence that points to arcDivision", async () => {
    const answer = await placeWork(request({ team: "team-ui" }), deps());
    expect(answer).toEqual({
      ok: false,
      message: expect.stringContaining("An arc's own division is arcDivision, not team."),
    });
  });
});
