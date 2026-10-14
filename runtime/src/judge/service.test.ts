import { describe, expect, it, vi } from "vitest";
import { fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { judge, resolveJudgementTarget, type JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
const state = { text: "I want my money back." };

function adapter(overrides: Partial<JudgementAdapter> = {}): JudgementAdapter {
  return {
    provider: "typesafe",
    supports: ["choice", "score", "noul"],
    judge: vi.fn(async ({ model }) => ({ model, answers: { refund: { type: "noul" as const, noul: 0.97 } } })),
    ...overrides,
  };
}

function deps(overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
  let clock = 0;
  return {
    chain: () => ["typesafe/jev-1.13.0"],
    adapters: [adapter()],
    isConnected: () => true,
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => "https://api.typesafe.ai/v1",
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    ...overrides,
  };
}

describe("resolving which judgement model answers", () => {
  it("takes the catalogue's lead for the first connected provider", () => {
    expect(resolveJudgementTarget({}, deps())).toEqual({ provider: "typesafe", model: "jev-1.13.0" });
  });

  it("answers nobody when no judgement provider is connected", () => {
    expect(resolveJudgementTarget({}, deps({ isConnected: () => false }))).toBeNull();
  });

  it("honours the operator switching the provider off", () => {
    expect(resolveJudgementTarget({}, deps({ isSwitchedOff: () => true }))).toBeNull();
  });

  it("ignores a catalogue provider that has no adapter yet", () => {
    expect(resolveJudgementTarget({}, deps({ chain: () => ["acme/judge-1"] }))).toBeNull();
  });

  it("lets a caller pin a version the catalogue does not list yet, on a connected provider only", () => {
    expect(resolveJudgementTarget({ model: "typesafe/jev-1.14.0" }, deps())).toEqual({
      provider: "typesafe",
      model: "jev-1.14.0",
    });
    expect(resolveJudgementTarget({ model: "jev-1.14.0" }, deps())).toEqual({
      provider: "typesafe",
      model: "jev-1.14.0",
    });
    expect(resolveJudgementTarget({ model: "acme/judge-1" }, deps())).toBeNull();
  });
});

describe("judge", () => {
  it("names the provider and model that answered, so a threshold is never applied to another backend", async () => {
    const result = await judge({ state, questions }, deps());
    expect(result).toMatchObject({ provider: "typesafe", model: "jev-1.13.0", answers: { refund: { noul: 0.97 } } });
    expect(typeof result.latencyMs).toBe("number");
  });

  it("refuses a malformed request before spending a call", async () => {
    // The spy is held on its own: reading `adapter.judge` back off the object
    // is an unbound method reference, which the type-aware linter refuses.
    const judgeSpy = vi.fn();
    await expect(
      judge({ state, questions: {} }, deps({ adapters: [adapter({ judge: judgeSpy })] })),
    ).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it("says not_connected when nothing can answer, which is what the tool turns into 'use your own reasoning'", async () => {
    await expect(judge({ state, questions }, deps({ isConnected: () => false }))).rejects.toMatchObject({
      kind: "not_connected",
    });
    await expect(judge({ state, questions }, deps({ resolveApiKey: async () => undefined }))).rejects.toMatchObject({
      kind: "not_connected",
    });
  });

  it("refuses a primitive the connected backend cannot answer, by question id", async () => {
    const judgeSpy = vi.fn();
    const limited = adapter({ supports: ["choice"], judge: judgeSpy });
    const error = await judge({ state, questions }, deps({ adapters: [limited] })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JudgementError);
    expect((error as JudgementError).message).toContain("refund (noul)");
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it("retries a transient failure inside the deadline, then succeeds", async () => {
    const flaky = vi
      .fn()
      .mockRejectedValueOnce(new JudgementError("transient", "TypeSafe: HTTP 529", 529))
      .mockResolvedValueOnce({ model: "jev-1.13.0", answers: { refund: { type: "noul", noul: 0.9 } } });
    const result = await judge({ state, questions }, deps({ adapters: [adapter({ judge: flaky })] }));
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(result.answers.refund).toEqual({ type: "noul", noul: 0.9 });
  });

  it("never retries a refusal, and never retries past the overall deadline", async () => {
    const refused = vi.fn().mockRejectedValue(new JudgementError("auth", "TypeSafe: bad key", 401));
    await expect(judge({ state, questions }, deps({ adapters: [adapter({ judge: refused })] }))).rejects.toMatchObject({
      kind: "auth",
    });
    expect(refused).toHaveBeenCalledTimes(1);

    const down = vi.fn().mockRejectedValue(new JudgementError("transient", "TypeSafe: HTTP 529", 529));
    await expect(
      judge({ state, questions, deadlineMs: 200 }, deps({ adapters: [adapter({ judge: down })] })),
    ).rejects.toMatchObject({ kind: "transient" });
    // The first back-off (300 ms) would cross a 200 ms deadline, so there is no second attempt.
    expect(down).toHaveBeenCalledTimes(1);
  });
});

// The operator's choice, Admin > Judgement Models: `agents.defaults.judgementModel`.
// Two fixture judgement providers, each with an adapter, so the choice has somewhere to go.
describe("the installation's judgement model", () => {
  const LEAD = "player-one-fixture-judge-a";
  const OTHER = "player-one-fixture-judge-b";
  const two = (overrides: Partial<JudgeServiceDeps> = {}) =>
    deps({
      chain: () => [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`],
      adapters: [adapter({ provider: LEAD }), adapter({ provider: OTHER })],
      ...overrides,
    });
  const chosen = (ref: string): PlayerOneConfig => ({ agents: { defaults: { judgementModel: ref } } });

  it("answers with the chosen model when a call pins none and its provider is usable", () => {
    expect(resolveJudgementTarget({ cfg: chosen(`${OTHER}/judge-b-other`) }, two())).toEqual({
      provider: OTHER,
      model: "judge-b-other",
    });
  });

  it("lets a call's own pin win over it", () => {
    expect(
      resolveJudgementTarget({ cfg: chosen(`${OTHER}/judge-b-other`), model: `${LEAD}/judge-a-pinned` }, two()),
    ).toEqual({ provider: LEAD, model: "judge-a-pinned" });
  });

  it("falls to the chain's lead when the chosen provider is not connected, switched off or has no adapter", () => {
    const lead = { provider: LEAD, model: "judge-a-lead" };
    const choice = { cfg: chosen(`${OTHER}/judge-b-other`) };
    expect(resolveJudgementTarget(choice, two({ isConnected: (provider) => provider !== OTHER }))).toEqual(lead);
    expect(resolveJudgementTarget(choice, two({ isSwitchedOff: (provider) => provider === OTHER }))).toEqual(lead);
    expect(resolveJudgementTarget(choice, two({ adapters: [adapter({ provider: LEAD })] }))).toEqual(lead);
    expect(resolveJudgementTarget({ cfg: chosen("player-one-fixture-judge-gone/judge-x") }, two())).toEqual(lead);
  });

  it("runs a superseded choice as its successor", () => {
    const restore = installFixtureCatalogue();
    try {
      const judge = fixtureModel("media-judge");
      const target = resolveJudgementTarget(
        { cfg: chosen(`${judge.provider}/fixture-judge-legacy`) },
        deps({
          // A lead that differs from the successor, so only the choice can land on it.
          chain: () => [`${judge.provider}/fixture-judge-lead`],
          adapters: [adapter({ provider: judge.provider })],
          dispatchModelId: curatedDispatchModelId,
        }),
      );
      expect(target).toEqual({ provider: judge.provider, model: judge.id });
    } finally {
      restore();
    }
  });

  it("is what the judge calls", async () => {
    const other = adapter({ provider: OTHER });
    const result = await judge(
      { state, questions, cfg: chosen(`${OTHER}/judge-b-other`) },
      two({ adapters: [adapter({ provider: LEAD }), other] }),
    );
    expect(result).toMatchObject({ provider: OTHER, model: "judge-b-other" });
  });
});
