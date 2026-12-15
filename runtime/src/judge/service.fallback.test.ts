import { describe, expect, it, vi, type Mock } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { judge, judgementCandidates, prepareJudgeTarget, type JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

/**
 * Like routing, the judge falls back: an unpinned call that fails on its model
 * moves to the next usable one in the chain, inside the same deadline. A pinned
 * call never moves, and a request the caller got wrong is never retried elsewhere.
 */

const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
const state = "I want my money back.";

// judge as a property, not the interface's method, so asserting on the mock is not an unbound method.
type MockAdapter = Omit<JudgementAdapter, "judge"> & { judge: Mock<JudgementAdapter["judge"]> };

const answering = (provider: string): MockAdapter => ({
  provider,
  supports: ["choice", "score", "noul"],
  judge: vi.fn<JudgementAdapter["judge"]>(async ({ model }) => ({
    model,
    answers: { refund: { type: "noul" as const, noul: 0.9 } },
  })),
});
const failing = (provider: string, error: JudgementError): MockAdapter => ({
  provider,
  supports: ["choice", "score", "noul"],
  judge: vi.fn<JudgementAdapter["judge"]>(async () => {
    throw error;
  }),
});

function deps(adapters: JudgementAdapter[], overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
  let clock = 0;
  return {
    chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna", "vercel-ai-gateway/typesafe-ai/jev-1.13.0"],
    adapters,
    isConnected: () => true,
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => undefined,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    ...overrides,
  };
}

describe("judge falls back along the chain", () => {
  it.each([
    ["a refused key", new JudgementError("auth", "bad key", 401)],
    ["a spent account", new JudgementError("account", "quota", 429)],
    ["an outage that outlasts its retries", new JudgementError("transient", "HTTP 529", 529)],
    ["an unreadable answer", new JudgementError("bad_response", "no answers")],
  ])("moves to the next model after %s, and says which one answered", async (_label, error) => {
    const first = failing("typesafe", error);
    const second = answering("openai");
    const result = await judge({ state, questions }, deps([first, second, answering("vercel-ai-gateway")]));
    expect(result).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
    expect(second.judge).toHaveBeenCalledOnce();
  });

  it("takes the next one when a provider has no usable key", async () => {
    const result = await judge(
      { state, questions },
      deps([answering("typesafe"), answering("openai")], {
        resolveApiKey: async (provider) => (provider === "typesafe" ? undefined : "k"),
      }),
    );
    expect(result.provider).toBe("openai");
  });

  it("leaves the next model its share of the deadline when one hangs", async () => {
    let clock = 0;
    const hung: MockAdapter = {
      provider: "typesafe",
      supports: ["choice", "score", "noul"],
      // Cut off at its share: a third of the 20 seconds, with two models after it.
      judge: vi.fn<JudgementAdapter["judge"]>(async () => {
        clock += 7_000;
        throw new JudgementError("transient", "timed out");
      }),
    };
    const next = answering("openai");
    const result = await judge(
      { state, questions },
      deps([hung, next, answering("vercel-ai-gateway")], {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    );
    expect(result.provider).toBe("openai");
    expect(hung.judge).toHaveBeenCalledOnce();
  });

  it("never moves a pinned call: its caller tuned a threshold against that model", async () => {
    const pinned = failing("typesafe", new JudgementError("auth", "bad key", 401));
    const other = answering("openai");
    const recordFailure = vi.fn<NonNullable<JudgeServiceDeps["recordFailure"]>>(async () => {});
    await expect(
      judge(
        { state, questions, model: "typesafe/jev-1.13.0" },
        deps([pinned, other], { account: () => ({ usable: true, profileId: "typesafe:default" }), recordFailure }),
      ),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(other.judge).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledTimes(1);
    expect(recordFailure.mock.calls[0]?.[0]).toMatchObject({
      target: { provider: "typesafe", model: "jev-1.13.0" },
      profileId: "typesafe:default",
    });
  });

  it("fails over an automatic prepared target when TypeSafe is out of credits, and records the failure", async () => {
    const outOfCredits = new JudgementError(
      "account",
      "TypeSafe: Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
      402,
      { billing: true },
    );
    const first = failing("typesafe", outOfCredits);
    const second = answering("openai");
    const recordFailure = vi.fn<NonNullable<JudgeServiceDeps["recordFailure"]>>(async () => {});
    const serviceDeps = deps([first, second], {
      account: (provider) => ({ usable: true, profileId: `${provider}:default` }),
      recordFailure,
    });
    const prepared = await prepareJudgeTarget({ model: "typesafe/jev-1.13.0", automatic: true }, serviceDeps);
    const result = await judge(
      { state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared },
      serviceDeps,
    );
    expect(result).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
    expect(second.judge).toHaveBeenCalledOnce();
    expect(recordFailure).toHaveBeenCalledTimes(1);
    expect(recordFailure.mock.calls[0]?.[0]).toMatchObject({
      target: { provider: "typesafe", model: "jev-1.13.0" },
      profileId: "typesafe:default",
      error: outOfCredits,
    });
  });

  it("fails over an automatic non-prepared pick on wire failure, while keeping real caller pins fixed", async () => {
    const outOfCredits = new JudgementError("account", "TypeSafe: no available credits", 402, { billing: true });
    const first = failing("typesafe", outOfCredits);
    const second = answering("openai");
    const serviceDeps = deps([first, second]);
    const automaticResult = await judge(
      { state, questions, model: "typesafe/jev-1.13.0", automatic: true },
      serviceDeps,
    );
    expect(automaticResult).toMatchObject({ provider: "openai", model: "gpt-6-luna" });

    const pinnedFirst = failing("typesafe", outOfCredits);
    const pinnedSecond = answering("openai");
    await expect(
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: false }, deps([pinnedFirst, pinnedSecond])),
    ).rejects.toMatchObject({ kind: "account", billing: true });
    expect(pinnedSecond.judge).not.toHaveBeenCalled();

    // Prepared non-automatic caller pins also never fail over.
    const preparedPinnedFirst = failing("typesafe", outOfCredits);
    const preparedPinnedSecond = answering("openai");
    const preparedPinnedDeps = deps([preparedPinnedFirst, preparedPinnedSecond]);
    const preparedPinned = await prepareJudgeTarget(
      { model: "typesafe/jev-1.13.0", automatic: false },
      preparedPinnedDeps,
    );
    await expect(
      judge(
        { state, questions, model: "typesafe/jev-1.13.0", automatic: false, prepared: preparedPinned },
        preparedPinnedDeps,
      ),
    ).rejects.toMatchObject({ kind: "account", billing: true });
    expect(preparedPinnedSecond.judge).not.toHaveBeenCalled();
  });

  it("never retries a request the caller got wrong on another model", async () => {
    const refused = failing("typesafe", new JudgementError("invalid_request", "too large", 400));
    const other = answering("openai");
    await expect(judge({ state, questions }, deps([refused, other]))).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(other.judge).not.toHaveBeenCalled();
  });

  it("reports the last failure when every model fails", async () => {
    await expect(
      judge(
        { state, questions },
        deps([
          failing("typesafe", new JudgementError("auth", "bad key", 401)),
          failing("openai", new JudgementError("account", "billing", 402)),
          failing("vercel-ai-gateway", new JudgementError("auth", "gateway key", 401)),
        ]),
      ),
    ).rejects.toMatchObject({ message: "gateway key" });
  });

  it("tries the first placed row first, then the rest of the chain", () => {
    const order = judgementCandidates(
      {},
      {
        ...deps([answering("typesafe"), answering("openai"), answering("vercel-ai-gateway")]),
        kindLists: () => ({ routable: ["openai/gpt-6-luna"], notRoutable: [] }),
      },
    ).map((target) => target.provider);
    expect(order).toEqual(["openai", "typesafe", "vercel-ai-gateway"]);
  });
});
