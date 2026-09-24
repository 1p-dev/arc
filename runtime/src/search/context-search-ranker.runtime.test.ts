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
  cheapest: vi.fn(),
  workspaceGet: vi.fn(),
}));

vi.mock("../judge/service.js", () => ({
  judge: doubles.judge,
  resolveJudgementTarget: doubles.resolveJudgementTarget,
}));
vi.mock("../agents/simple-completion.js", () => ({ completeSimpleText: doubles.completeSimpleText }));
vi.mock("../catalog/curated-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../catalog/curated-models.js")>()),
  cheapestCuratedChatModelForProvider: doubles.cheapest,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: doubles.workspaceGet,
}));

import type { EasyConfig } from "../config/config.js";
import { JudgementError } from "../judge/types.js";
import type { Candidate } from "./context-search-candidates.js";
import { createRankedSearchDeps } from "./context-search-ranker.runtime.js";
import { assignCandidateKeys } from "./context-search-rankers.js";

const CONFIG = {} as EasyConfig;
const ctx = { agentId: "main", config: CONFIG, agentDir: "/agents/main", modelProvider: "anthropic" };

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
  for (const double of Object.values(doubles)) {
    double.mockReset();
  }
});

describe("which model ranks", () => {
  it("is the connected judgement model", () => {
    doubles.resolveJudgementTarget.mockReturnValue({ provider: "typesafe", model: "jev-1.13.0" });
    expect(createRankedSearchDeps(ctx).chooseRanker()).toEqual({
      kind: "judgement",
      provider: "typesafe",
      model: "jev-1.13.0",
    });
    expect(doubles.resolveJudgementTarget).toHaveBeenCalledWith({ cfg: CONFIG, agentDir: "/agents/main" });
  });

  it("is otherwise the cheapest curated chat model of the serving provider", () => {
    doubles.resolveJudgementTarget.mockReturnValue(null);
    doubles.cheapest.mockImplementation((provider: string) => (provider === "anthropic" ? "claude-cheap" : undefined));
    expect(createRankedSearchDeps(ctx).chooseRanker()).toEqual({
      kind: "chat",
      provider: "anthropic",
      model: "claude-cheap",
    });
  });
});

describe("the judgement ranker", () => {
  it("asks the pinned model with a three-second deadline and reads the probabilities", async () => {
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { c01: { type: "noul", noul: 0.91 } },
      usage: { inputTokens: 900, outputTokens: 4 },
      latencyMs: 480,
    });
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0" },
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
      model: "typesafe/jev-1.13.0",
      cfg: CONFIG,
      agentDir: "/agents/main",
      deadlineMs: 3000,
    });
    expect(Object.keys(call.questions)).toEqual(["c01"]);
  });

  it("turns a judgement error into a reason", async () => {
    doubles.judge.mockRejectedValue(new JudgementError("transient", "the judgment call did not finish in time"));
    const run = await createRankedSearchDeps(ctx).runRanker(
      { kind: "judgement", provider: "typesafe", model: "jev-1.13.0" },
      "b",
      KEYED,
    );
    expect(run).toMatchObject({ ok: false, reason: "the judgment call did not finish in time" });
  });
});

describe("the chat ranker", () => {
  const choice = { kind: "chat" as const, provider: "anthropic", model: "claude-cheap" };

  it("sends the ranking prompt to the chosen model with a six-second deadline and reads its JSON", async () => {
    doubles.completeSimpleText.mockImplementation(
      async (params: { onUsage?: (u: { input: number; output: number }) => void }) => {
        params.onUsage?.({ input: 1200, output: 20 });
        return '```json\n{"c01": 0.8}\n```';
      },
    );
    const run = await createRankedSearchDeps(ctx).runRanker(choice, "the brief", KEYED);
    expect(run).toMatchObject({
      ok: true,
      scores: new Map([["c01", 0.8]]),
      model: "claude-cheap",
      inputTokens: 1200,
      outputTokens: 20,
    });
    const params = doubles.completeSimpleText.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      cfg: CONFIG,
      agentId: "main",
      agentDir: "/agents/main",
      modelRef: { provider: "anthropic", model: "claude-cheap" },
      maxTokens: 2000,
      timeoutMs: 6000,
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

  it("names a provider error", async () => {
    doubles.completeSimpleText.mockRejectedValue(new Error("rate limited (429)"));
    expect(await createRankedSearchDeps(ctx).runRanker(choice, "b", KEYED)).toMatchObject({
      ok: false,
      reason: "rate limited (429)",
    });
  });
});

describe("the rest of the turn", () => {
  it("cannot tell attached tools without a session and a workspace", async () => {
    expect(await createRankedSearchDeps(ctx).attachedToolNames()).toBeNull();
  });

  it("resolves workspace roots and skips the ones that do not resolve", async () => {
    doubles.workspaceGet.mockImplementation(async (id: string) =>
      id === "ws-1" ? { id, localPath: "/srv/workspaces/docs" } : null,
    );
    expect(await createRankedSearchDeps(ctx).workspaceFoldRoots(["ws-1", "ws-gone"])).toEqual(
      new Map([["ws-1", "/srv/workspaces/docs"]]),
    );
  });
});
