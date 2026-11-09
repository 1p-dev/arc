import { describe, expect, it, vi, type Mock } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import type { PlayerOneConfig } from "../config/config.js";
import { judge, judgementCandidates, type JudgeServiceDeps } from "./service.js";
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
    await expect(
      judge({ state, questions, model: "typesafe/jev-1.13.0" }, deps([pinned, other])),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(other.judge).not.toHaveBeenCalled();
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

  it("tries the operator's choice first, then the rest of the chain", () => {
    const cfg = { agents: { defaults: { judgementModel: "openai/gpt-6-luna" } } } as unknown as PlayerOneConfig;
    const order = judgementCandidates(
      { cfg },
      deps([answering("typesafe"), answering("openai"), answering("vercel-ai-gateway")]),
    ).map((target) => target.provider);
    expect(order).toEqual(["openai", "typesafe", "vercel-ai-gateway"]);
  });
});
