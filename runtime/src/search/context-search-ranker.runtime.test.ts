/**
 * The ranker's I/O half: which model ranks, and the two calls with their
 * deadlines, pinned model and failure reasons. The judge service and the
 * chat completion are doubled; everything else is real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  judge: vi.fn(),
  resolveJudgementTarget: vi.fn(),
  completeSimpleText: vi.fn(),
  workspaceGet: vi.fn(),
  listMemorySystems: vi.fn(),
  loadSessionMetaPoint: vi.fn(),
  logInfo: vi.fn(),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (name: string) => {
      const logger = original.createSubsystemLogger(name);
      return name === "context-search" ? { ...logger, info: doubles.logInfo } : logger;
    },
  };
});
vi.mock("../judge/service.js", () => ({
  judge: doubles.judge,
  resolveJudgementTarget: doubles.resolveJudgementTarget,
}));
vi.mock("../agents/simple-completion.js", () => ({ completeSimpleText: doubles.completeSimpleText }));
vi.mock("../knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../knowledge/memory-systems.js")>()),
  listMemorySystems: doubles.listMemorySystems,
}));
vi.mock("../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-files.js")>()),
  loadSessionMetaPoint: doubles.loadSessionMetaPoint,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: doubles.workspaceGet,
}));

import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { curatedEffortSpec, pickEffort } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { JudgementError } from "../judge/types.js";
import type { Candidate } from "./context-search-candidates.js";
import { HEADER_EXPLANATION, resetExplanationsForTests } from "./context-search-explained.js";
import { createRankedSearchDeps } from "./context-search-ranker.runtime.js";
import { assignCandidateKeys, buildRankedSearchLog } from "./context-search-rankers.js";

useFixtureCatalogue();

const CONFIG = {} as PlayerOneConfig;
/** A fixed clock: the ranker's deadline and latency read only this, so no
 *  test depends on how long the machine takes. A double moves it on. */
const clock = { now: 0 };
const ctx = {
  agentId: "main",
  config: CONFIG,
  agentDir: "/agents/main",
  modelProvider: "anthropic",
  now: () => clock.now,
};

const KEYED = assignCandidateKeys([
  {
    kind: "skill",
    id: "telegram-connect",
    label: "Connect a Telegram bot",
    text: "telegram-connect: Connect a Telegram bot",
    source: "skills",
    sources: ["skills"],
    budgetSource: "skills",
  } satisfies Candidate,
]);

beforeEach(() => {
  clock.now = 0;
  for (const double of Object.values(doubles)) {
    double.mockReset();
  }
});

describe("the judgement ranker", () => {
  it("runs an automatic list pick unpinned with a three-second deadline so judge() can fail over across decision models", async () => {
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { c01: { type: "noul", noul: 0.91 } },
      usage: { inputTokens: 900, outputTokens: 4 },
      latencyMs: 480,
    });
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
      "the brief",
      KEYED,
    );
    expect(run).toEqual({
      ok: true,
      scores: new Map([["c01", 0.91]]),
      model: "jev-1.13.0",
      latencyMs: 480,
      inputTokens: 900,
      outputTokens: 4,
    });
    const call = doubles.judge.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      state: { brief: "the brief" },
      cfg: CONFIG,
      agentDir: "/agents/main",
      deadlineMs: 3000,
    });
    expect(call).not.toHaveProperty("model");
    expect(call).not.toHaveProperty("automatic");
    expect(Object.keys(call.questions)).toEqual(["c01"]);
  });

  it("keeps an explicit routing rule pinned and does not fail over when it runs out of credits", async () => {
    doubles.judge.mockRejectedValue(
      new JudgementError(
        "account",
        "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
        402,
        { billing: true },
      ),
    );
    const run = await createRankedSearchDeps({
      ...ctx,
      modelProvider: "anthropic",
      modelId: "claude-cheap",
    }).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "rule", ruleId: "pin-jev" },
      "the brief",
      KEYED,
    );
    expect(doubles.judge.mock.calls[0]?.[0]).toMatchObject({
      model: "typesafe/jev-1.13.0",
      automatic: false,
    });
    expect(doubles.completeSimpleText).not.toHaveBeenCalled();
    expect(run).toMatchObject({
      ok: false,
      reason: "the decision model's account is out of credits",
    });
  });

  it("fails over from an out-of-credits automatic decision model to the chat ranker", async () => {
    doubles.judge.mockImplementation(async () => {
      clock.now += 250;
      throw new JudgementError(
        "account",
        "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
        402,
        { billing: true },
      );
    });
    doubles.completeSimpleText.mockImplementation(async () => {
      clock.now += 600;
      return '{"c01": 0.85}';
    });
    const run = await createRankedSearchDeps({
      ...ctx,
      modelProvider: "anthropic",
      modelId: "claude-cheap",
    }).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
      "the brief",
      KEYED,
    );
    expect(doubles.completeSimpleText).toHaveBeenCalledTimes(1);
    expect(run).toMatchObject({
      ok: true,
      kind: "chat",
      model: "claude-cheap",
      scores: new Map([["c01", 0.85]]),
      latencyMs: 850,
      attempts: [
        {
          provider: "typesafe",
          model: "jev-1.13.0",
          reason: "the decision model's account is out of credits",
        },
      ],
    });
  });

  it("names out-of-credits in plain words when the automatic decision model fails and no chat fallback exists", async () => {
    doubles.judge.mockRejectedValue(
      new JudgementError(
        "account",
        "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
        402,
        { billing: true },
      ),
    );
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
      "b",
      KEYED,
    );
    expect(run).toMatchObject({
      ok: false,
      reason: "the decision model's account is out of credits",
    });
  });

  it("does not fail over to the chat ranker on an invalid_request error", async () => {
    doubles.judge.mockRejectedValue(new JudgementError("invalid_request", "request too large", 400));
    const run = await createRankedSearchDeps({
      ...ctx,
      modelProvider: "anthropic",
      modelId: "claude-cheap",
    }).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
      "the brief",
      KEYED,
    );
    expect(doubles.completeSimpleText).not.toHaveBeenCalled();
    expect(run).toMatchObject({ ok: false, reason: "request too large" });
  });

  it("turns a judgement error into a reason", async () => {
    doubles.judge.mockImplementation(async () => {
      clock.now += 1200;
      throw new JudgementError("transient", "the judgment call did not finish in time");
    });
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
      "b",
      KEYED,
    );
    // The latency is read off the ranker's clock.
    expect(run).toMatchObject({ ok: false, reason: "the judgment call did not finish in time", latencyMs: 1200 });
  });
});

describe("the chat ranker", () => {
  const choice = { kind: "chat" as const, provider: "anthropic", model: "claude-cheap", step: "fast" as const };

  it("sends the ranking prompt to the chosen model with a ten-second deadline and reads its JSON", async () => {
    doubles.completeSimpleText.mockImplementation(
      async (params: { onUsage?: (u: { input: number; output: number }) => void }) => {
        params.onUsage?.({ input: 1200, output: 20 });
        clock.now += 4800;
        return '```json\n{"c01": 0.8}\n```';
      },
    );
    const run = await createRankedSearchDeps(ctx).runRanker(choice, "the brief", KEYED);
    expect(run).toMatchObject({
      ok: true,
      scores: new Map([["c01", 0.8]]),
      model: "claude-cheap",
      latencyMs: 4800,
      inputTokens: 1200,
      outputTokens: 20,
    });
    const params = doubles.completeSimpleText.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      cfg: CONFIG,
      agentId: "main",
      agentDir: "/agents/main",
      modelRef: { provider: "anthropic", model: "claude-cheap" },
      // Room for a model that reasons before it answers (#841); no level, no doubling.
      maxTokens: 4000,
      timeoutMs: 10000,
      throwOnProviderError: true,
    });
    expect(params.message).toContain("<brief>\nthe brief\n</brief>");
    expect(params.message).toContain("c01 skill");
  });

  it("fails when the answer cannot be read, or is empty", async () => {
    doubles.completeSimpleText.mockResolvedValueOnce("The first one looks best.").mockResolvedValueOnce(null);
    const deps = createRankedSearchDeps(ctx);
    expect(await deps.runRanker(choice, "b", KEYED)).toMatchObject({
      ok: false,
      reason: "the ranker's answer could not be read",
    });
    expect(await deps.runRanker(choice, "b", KEYED)).toMatchObject({
      ok: false,
      reason: "the ranker answered with nothing",
    });
  });

  describe("walks the routed chain (#841)", () => {
    type Params = {
      modelRef: { provider: string; model: string };
      thinking?: string;
      maxTokens: number;
      timeoutMs: number;
      onUsage?: (u: { input: number; output: number }) => void;
    };
    /** What each completeSimpleText call was sent, in order. */
    const sent = (): Params[] => doubles.completeSimpleText.mock.calls.map((call) => call[0] as Params);
    const chain = {
      kind: "chat" as const,
      provider: "ollama",
      model: "minimax-m3",
      level: "off",
      step: "fast" as const,
      next: [
        { provider: "ollama", model: "deepseek-v4.1-flash", level: "low" },
        { provider: "ollama", model: "glm-5.3", level: "low" },
      ],
    };
    it("moves past an empty or reasoning-only answer to the next entry, each at the budget its level needs", async () => {
      doubles.completeSimpleText
        .mockImplementationOnce(async () => null)
        .mockImplementationOnce(async (params: Params) => {
          params.onUsage?.({ input: 1200, output: 8000 });
          return null;
        })
        .mockImplementationOnce(async (params: Params) => {
          params.onUsage?.({ input: 1200, output: 30 });
          return '{"c01": 0.8}';
        });
      const run = await createRankedSearchDeps(ctx).runRanker(chain, "b", KEYED);
      expect(run).toMatchObject({
        ok: true,
        scores: new Map([["c01", 0.8]]),
        provider: "ollama",
        model: "glm-5.3",
        level: "low",
        inputTokens: 1200,
        outputTokens: 30,
        attempts: [
          { provider: "ollama", model: "minimax-m3", level: "off", reason: "the ranker answered with nothing" },
          {
            provider: "ollama",
            model: "deepseek-v4.1-flash",
            level: "low",
            reason: "the ranker model returned only reasoning",
          },
        ],
      });
      const calls = sent().map((params) => ({
        model: params.modelRef.model,
        thinking: params.thinking,
        maxTokens: params.maxTokens,
      }));
      // Each entry runs at its own level; `off` keeps the plain budget, a
      // thinking level doubles it.
      expect(calls).toEqual([
        { model: "minimax-m3", thinking: "off", maxTokens: 4000 },
        { model: "deepseek-v4.1-flash", thinking: "low", maxTokens: 8000 },
        { model: "glm-5.3", thinking: "low", maxTokens: 8000 },
      ]);
    });

    it("cuts an entry that hangs at the deadline less the next entry's reserve, and the next answers in what is left (#841)", async () => {
      // The live failure: deepseek at high used all 10 s and minimax never ran.
      vi.useFakeTimers({ now: 0 });
      try {
        const pair = {
          kind: "chat" as const,
          provider: "ollama",
          model: "deepseek-v4.1-flash",
          level: "high",
          step: "rule" as const,
          ruleId: "ranker",
          next: [{ provider: "ollama", model: "minimax-m3", level: "off" }],
        };
        doubles.completeSimpleText
          .mockImplementationOnce(() => new Promise(() => {}))
          .mockImplementationOnce(async () => {
            clock.now += 1300;
            return '{"c01": 0.8}';
          });
        const running = createRankedSearchDeps({ ...ctx, now: () => Date.now() + clock.now }).runRanker(
          pair,
          "b",
          KEYED,
        );
        await vi.advanceTimersByTimeAsync(7000);
        // Cut at 7 s, the second entry is already asked, with the 3 s left.
        expect(sent().map((params) => params.timeoutMs)).toEqual([7000, 3000]);
        expect(await running).toMatchObject({
          ok: true,
          model: "minimax-m3",
          latencyMs: 8300,
          attempts: [
            {
              model: "deepseek-v4.1-flash",
              level: "high",
              reason: "the ranker did not answer within 7 s",
            },
          ],
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives a lone entry the whole deadline", async () => {
      doubles.completeSimpleText.mockResolvedValue('{"c01": 0.8}');
      await createRankedSearchDeps(ctx).runRanker(
        { kind: "chat", provider: "ollama", model: "minimax-m3", level: "off", step: "fast" },
        "b",
        KEYED,
      );
      expect(sent().map((params) => params.timeoutMs)).toEqual([10000]);
    });

    it("gives each entry what is left of the one deadline less the reserve for the entry after it", async () => {
      doubles.completeSimpleText
        .mockImplementationOnce(async () => {
          clock.now += 2000;
          return null;
        })
        .mockImplementationOnce(async () => {
          clock.now += 1000;
          return null;
        })
        .mockImplementationOnce(async () => '{"c01": 0.8}');
      expect(await createRankedSearchDeps(ctx).runRanker(chain, "b", KEYED)).toMatchObject({
        ok: true,
        model: "glm-5.3",
      });
      // 10 s less the 3 s reserve; then 8 s left less the reserve; the last
      // entry takes all 7 s that remain.
      expect(sent().map((params) => params.timeoutMs)).toEqual([7000, 5000, 7000]);
    });

    it("passes over an entry the reserve leaves no time for, and names the last one tried", async () => {
      doubles.completeSimpleText.mockImplementation(async () => {
        clock.now += 7500;
        return null;
      });
      expect(await createRankedSearchDeps(ctx).runRanker(chain, "b", KEYED)).toMatchObject({
        ok: false,
        reason: "the ranker answered with nothing (ollama/glm-5.3[low])",
        attempts: [
          { model: "minimax-m3", reason: "the ranker answered with nothing" },
          { model: "glm-5.3", reason: "the ranker answered with nothing" },
        ],
      });
      // The first overran its 7 s; the middle entry had no time left beyond
      // the last one's reserve, and the last took the 2.5 s that remained.
      expect(sent().map((params) => [params.modelRef.model, params.timeoutMs])).toEqual([
        ["minimax-m3", 7000],
        ["glm-5.3", 2500],
      ]);
    });
  });

  it("runs an entry with no level at the level pickEffort gives its model, and budgets for it (#841)", async () => {
    const row = fixtureModel("l7-mini");
    const spec = curatedEffortSpec(row.provider, row.id);
    const level = spec ? pickEffort(spec) : undefined;
    // The fixture row thinks at its quickest setting, so the budget doubles.
    expect(level).toBeDefined();
    expect(level).not.toBe("off");
    doubles.completeSimpleText.mockResolvedValue('{"c01": 0.8}');
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "chat", provider: row.provider, model: row.id, step: "fast" },
      "b",
      KEYED,
    );
    expect(run).toMatchObject({ ok: true, level });
    expect(doubles.completeSimpleText.mock.calls[0]?.[0]).toMatchObject({ thinking: level, maxTokens: 8000 });
  });

  it("sends no level for a model the catalogue does not grade", async () => {
    doubles.completeSimpleText.mockResolvedValue('{"c01": 0.8}');
    await createRankedSearchDeps(ctx).runRanker(choice, "b", KEYED);
    expect(doubles.completeSimpleText.mock.calls[0]?.[0]).not.toHaveProperty("thinking");
  });

  it("names a model that spent its answer on reasoning and wrote no text (#841)", async () => {
    doubles.completeSimpleText.mockImplementation(
      async (params: { onUsage?: (u: { input: number; output: number }) => void }) => {
        params.onUsage?.({ input: 1200, output: 8000 });
        return null;
      },
    );
    expect(await createRankedSearchDeps(ctx).runRanker(choice, "b", KEYED)).toMatchObject({
      ok: false,
      reason: "the ranker model returned only reasoning",
    });
  });

  it("names a provider error", async () => {
    doubles.completeSimpleText.mockRejectedValue(new Error("rate limited (429)"));
    expect(await createRankedSearchDeps(ctx).runRanker(choice, "b", KEYED)).toMatchObject({
      ok: false,
      reason: "rate limited (429)",
    });
  });
});

describe("what a session has been told (operator ruling)", () => {
  const header = [HEADER_EXPLANATION];
  beforeEach(() => {
    resetExplanationsForTests();
  });

  it("tells a session once, and again when its compaction count rises, from one row read", () => {
    const deps = createRankedSearchDeps({ ...ctx, sessionKey: "agent:main:aa:one" });
    doubles.loadSessionMetaPoint.mockReturnValue({ compactionCount: 2 });
    expect(deps.explanations(header)).toEqual(new Set(header));
    expect(deps.explanations(header)).toEqual(new Set());
    doubles.loadSessionMetaPoint.mockReturnValue({ compactionCount: 3 });
    expect(deps.explanations(header)).toEqual(new Set(header));
    expect(doubles.loadSessionMetaPoint).toHaveBeenCalledWith("agent:main:aa:one", "main");
  });

  it("tells a call with no session key everything, every time, and reads nothing", () => {
    const deps = createRankedSearchDeps(ctx);
    expect(deps.explanations(header)).toEqual(new Set(header));
    expect(deps.explanations(header)).toEqual(new Set(header));
    expect(doubles.loadSessionMetaPoint).not.toHaveBeenCalled();
  });

  it("tells everything when the session's row cannot be read", () => {
    const deps = createRankedSearchDeps({ ...ctx, sessionKey: "agent:main:aa:two" });
    doubles.loadSessionMetaPoint.mockImplementation(() => {
      throw new Error("store unavailable");
    });
    expect(deps.explanations(header)).toEqual(new Set(header));
    expect(deps.explanations(header)).toEqual(new Set(header));
  });
});

describe("the rest of the turn", () => {
  it("logs a search as counts, never a candidate's id", () => {
    createRankedSearchDeps(ctx).log(
      buildRankedSearchLog({ outcome: "failed", reason: "the ranker failed", sentUnranked: [KEYED[0].candidate] }),
    );
    expect(doubles.logInfo.mock.calls).toEqual([
      [
        "ranked search",
        {
          outcome: "failed",
          reason: "other",
          kinds: { skill: { found: 1, shown: 0, notShown: { unranked: 1 } } },
          sources: { skills: 1 },
          agentId: "main",
        },
      ],
    ]);
  });

  it("cannot tell attached tools without a session and a workspace", async () => {
    expect(await createRankedSearchDeps(ctx).attachedToolNames()).toBeNull();
  });

  it("resolves each workspace's root and the lines the search indexer writes for it, and skips the ones that do not resolve", async () => {
    doubles.workspaceGet.mockImplementation(async (id: string) =>
      id === "ws-1"
        ? { id, localPath: "/srv/workspaces/docs", name: "Docs", slug: "docs", description: "Shared docs." }
        : id === "ws-2"
          ? { id, localPath: "", name: "Scratch", slug: "scratch" }
          : null,
    );
    expect(await createRankedSearchDeps(ctx).workspaces(["ws-1", "ws-2", "ws-gone"])).toEqual(
      new Map([
        ["ws-1", { root: "/srv/workspaces/docs", header: ["Docs", "docs", "Shared docs."] }],
        ["ws-2", { header: ["Scratch", "scratch"] }],
      ]),
    );
  });

  it("lists the Memory Spaces' system roots, and none when they cannot be read (#841)", () => {
    doubles.listMemorySystems.mockReturnValueOnce([
      { slug: "brain", system_root: "/srv/workspaces/docs/brain" },
      { slug: "main", system_root: "/srv/agents/main/memory" },
    ]);
    expect(createRankedSearchDeps(ctx).memorySpaceRoots()).toEqual([
      "/srv/workspaces/docs/brain",
      "/srv/agents/main/memory",
    ]);
    doubles.listMemorySystems.mockImplementationOnce(() => {
      throw new Error("no database");
    });
    expect(createRankedSearchDeps(ctx).memorySpaceRoots()).toEqual([]);
  });
});
