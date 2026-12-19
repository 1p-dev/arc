import { describe, expect, it, vi } from "vitest";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { takeBusiestLoopHolderSinceLastRead } from "../infra/loop-holders.js";
import {
  judge,
  judgementCandidates,
  prepareJudgeTarget,
  resolveJudgementTarget,
  type JudgeServiceDeps,
} from "./service.js";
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

// The Decision Models page's two lists, read by the kind resolver (agents/routing/kind-resolver.ts).
// Two fixture judgement providers, each with an adapter, so a placement has somewhere to go.
describe("the Decision Models lists", () => {
  const LEAD = "player-one-fixture-judge-a";
  const OTHER = "player-one-fixture-judge-b";
  const placed = (routable: string[], notRoutable: string[] = []) => ({
    kindLists: () => ({ routable, notRoutable }),
  });
  const two = (overrides: Partial<JudgeServiceDeps> = {}) =>
    deps({
      chain: () => [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`],
      adapters: [adapter({ provider: LEAD }), adapter({ provider: OTHER })],
      ...overrides,
    });
  const order = (overrides: Partial<JudgeServiceDeps> = {}, params: { model?: string } = {}) =>
    judgementCandidates(params, two(overrides)).map((target) => `${target.provider}/${target.model}`);

  it("keeps the catalogue's order when nothing is placed", () => {
    expect(order()).toEqual([`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`]);
  });

  it("answers with the first placed row, and the rest of the order behind it", () => {
    expect(order(placed([`${OTHER}/judge-b-lead`]))).toEqual([`${OTHER}/judge-b-lead`, `${LEAD}/judge-a-lead`]);
  });

  it("lets a call's own pin win over it, with no fallback", () => {
    expect(resolveJudgementTarget({ model: `${LEAD}/judge-a-pinned` }, two(placed([`${OTHER}/judge-b-lead`])))).toEqual(
      { provider: LEAD, model: "judge-a-pinned" },
    );
  });

  it("passes over a placed row whose provider is not connected, switched off or has no adapter", () => {
    const first = placed([`${OTHER}/judge-b-lead`]);
    const lead = [`${LEAD}/judge-a-lead`];
    expect(order({ ...first, isConnected: (provider) => provider !== OTHER })).toEqual(lead);
    expect(order({ ...first, isSwitchedOff: (provider) => provider === OTHER })).toEqual(lead);
    expect(order({ ...first, adapters: [adapter({ provider: LEAD })] })).toEqual(lead);
  });

  it("never picks a row in the Not routable list, and still answers a call that names it", () => {
    const lower = placed([], [`${LEAD}/judge-a-lead`]);
    expect(order(lower)).toEqual([`${OTHER}/judge-b-lead`]);
    expect(order(lower, { model: `${LEAD}/judge-a-lead` })).toEqual([`${LEAD}/judge-a-lead`]);
  });

  it("passes over an ignored model for an unpinned call and a pin alike", () => {
    const ignored = { ignored: () => new Set([`${LEAD}/judge-a-lead`]) };
    expect(order(ignored)).toEqual([`${OTHER}/judge-b-lead`]);
    expect(order(ignored, { model: `${LEAD}/judge-a-lead` })).toEqual([]);
  });

  it("puts the operator's provider order first within the native tier, never across tiers", () => {
    const tiers = {
      chain: () => [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`, "player-one-fixture-judge-c/judge-c-fallback"],
      native: () => [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`],
      adapters: [
        adapter({ provider: LEAD }),
        adapter({ provider: OTHER }),
        adapter({ provider: "player-one-fixture-judge-c" }),
      ],
    };
    expect(order({ ...tiers, providerOrder: () => [OTHER, "player-one-fixture-judge-c"] })).toEqual([
      `${OTHER}/judge-b-lead`,
      `${LEAD}/judge-a-lead`,
      "player-one-fixture-judge-c/judge-c-fallback",
    ]);
  });

  it("refuses a pin on an ignored model even when another model of its provider is usable", () => {
    const ignored = { ignored: () => new Set([`${LEAD}/judge-a-lead`]) };
    expect(
      order(
        { ...ignored, chain: () => [`${LEAD}/judge-a-lead`, `${LEAD}/judge-a-second`] },
        { model: `${LEAD}/judge-a-lead` },
      ),
    ).toEqual([]);
    expect(
      order(
        { ...ignored, chain: () => [`${LEAD}/judge-a-lead`, `${LEAD}/judge-a-second`] },
        { model: `${LEAD}/judge-a-second` },
      ),
    ).toEqual([`${LEAD}/judge-a-second`]);
  });

  it("still lets a pin name a model of a provider whose lead row is ignored, as it could before", () => {
    const ignored = { ignored: () => new Set([`${LEAD}/judge-a-lead`]) };
    expect(order(ignored, { model: `${LEAD}/judge-a-newer` })).toEqual([`${LEAD}/judge-a-newer`]);
  });

  it("never reshuffles the fallbacks with the provider order, which only orders the native tier", () => {
    const chain = [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-fallback`, "player-one-fixture-judge-c/judge-c-fallback"];
    const tiers = {
      chain: () => chain,
      native: () => [`${LEAD}/judge-a-lead`],
      adapters: [
        adapter({ provider: LEAD }),
        adapter({ provider: OTHER }),
        adapter({ provider: "player-one-fixture-judge-c" }),
      ],
    };
    expect(order({ ...tiers, providerOrder: () => ["player-one-fixture-judge-c"] })).toEqual(chain);
  });

  it("offers a provider's other native models as rows a placement can name", () => {
    const offered = { offered: () => [`${OTHER}/judge-b-second`] };
    expect(order({ ...offered, ...placed([`${OTHER}/judge-b-second`]) })[0]).toBe(`${OTHER}/judge-b-second`);
    expect(order(offered)).toEqual([`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`]);
  });

  it("says the lists keep a model out, not that nothing is connected, when every row is placed or ignored", async () => {
    const lower = placed([], [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`]);
    const refused = await judge({ state, questions }, two(lower)).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(JudgementError);
    expect((refused as JudgementError).message).toContain("the Decision Models lists keep out");
    expect((refused as JudgementError).message).not.toContain("is connected");
  });

  // Frank, 2026-11-15: a model turned off for one kind serves nothing there, picked or not.
  it("never picks a model turned off for decisions, and refuses a pin on it, by key or bare id, with the way back on", async () => {
    const off = { kindLists: () => ({ routable: [], notRoutable: [], off: [`${LEAD}/judge-a-lead`] }) };
    expect(order(off)).toEqual([`${OTHER}/judge-b-lead`]);
    expect(order(off, { model: `${LEAD}/judge-a-lead` })).toEqual([]);
    for (const model of [`${LEAD}/judge-a-lead`, "judge-a-lead"]) {
      const refused = await judge({ state, questions, model }, two(off)).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(JudgementError);
      expect((refused as JudgementError).kind).toBe("invalid_request");
      expect((refused as JudgementError).message).toContain(`${LEAD}/judge-a-lead is turned off for decisions`);
      expect((refused as JudgementError).message).toContain("Routing & Models → Other Uses → Decisions");
    }
    // An unpinned call answers on the next row, and a pin on another model of the same provider still runs.
    expect(await judge({ state, questions }, two(off))).toMatchObject({ provider: OTHER });
    expect(order(off, { model: `${LEAD}/judge-a-newer` })).toEqual([`${LEAD}/judge-a-newer`]);
  });

  it("is what the judge calls", async () => {
    const result = await judge(
      { state, questions },
      two({
        ...placed([`${OTHER}/judge-b-lead`]),
        adapters: [adapter({ provider: LEAD }), adapter({ provider: OTHER })],
      }),
    );
    expect(result).toMatchObject({ provider: OTHER, model: "judge-b-lead" });
  });
});

describe("prepareJudgeTarget and loop-holder attribution", () => {
  it("resolves target and provider access once and reuses them across parallel judge calls", async () => {
    const adapterJudge = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { refund: { type: "noul" as const, noul: 0.97 } },
    }));
    const adapterDouble = adapter({ judge: adapterJudge });
    const resolveApiKey = vi.fn(async () => "k-prepared");
    const isConnected = vi.fn(() => true);
    const prepared = await prepareJudgeTarget(
      { model: "typesafe/jev-1.13.0", automatic: true },
      deps({ adapters: [adapterDouble], resolveApiKey, isConnected }),
    );
    const connectedCallsAfterPrepare = isConnected.mock.calls.length;
    const results = await Promise.all([
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared }),
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared }),
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared }),
    ]);
    expect(resolveApiKey).toHaveBeenCalledTimes(1);
    expect(isConnected).toHaveBeenCalledTimes(connectedCallsAfterPrepare);
    expect(adapterJudge).toHaveBeenCalledTimes(3);
    for (const result of results) {
      expect(result).toMatchObject({
        provider: "typesafe",
        model: "jev-1.13.0",
        answers: { refund: { type: "noul", noul: 0.97 } },
      });
    }
  });

  it("refuses unsupported question types even when given a prepared target", async () => {
    const adapterJudge = vi.fn();
    const choiceOnly = adapter({ supports: ["choice"], judge: adapterJudge });
    const prepared = await prepareJudgeTarget({ model: "typesafe/jev-1.13.0" }, deps({ adapters: [choiceOnly] }));
    await expect(judge({ state, questions, model: "typesafe/jev-1.13.0", prepared })).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(adapterJudge).not.toHaveBeenCalled();
  });

  it("rejects prepareJudgeTarget when model is blank, no provider is connected, or account is kept out", async () => {
    await expect(prepareJudgeTarget({ model: "   " }, deps())).rejects.toMatchObject({
      kind: "invalid_request",
    });
    await expect(
      prepareJudgeTarget({ model: "typesafe/jev-1.13.0" }, deps({ isConnected: () => false })),
    ).rejects.toMatchObject({
      kind: "not_connected",
    });
    await expect(
      prepareJudgeTarget(
        { model: "typesafe/jev-1.13.0", automatic: true },
        deps({
          account: (_provider, use) =>
            use ? { usable: false, reason: "accounts-kept-out" } : { usable: true, profileId: "p1" },
        }),
      ),
    ).rejects.toMatchObject({ kind: "account" });
  });

  it("never reuses a target prepared in a looser turn inside an outside or unattended turn", async () => {
    const operatorAdapterJudge = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { refund: { type: "noul" as const, noul: 0.99 } },
    }));
    const preparedInOperatorTurn = await runInTurnUseScope({ outside: false, unattended: false }, () =>
      prepareJudgeTarget(
        { model: "typesafe/jev-1.13.0", automatic: true },
        deps({
          adapters: [adapter({ judge: operatorAdapterJudge })],
          resolveApiKey: async () => "k-operator-only",
        }),
      ),
    );
    expect(preparedInOperatorTurn.turn).toEqual({ outside: false, unattended: false });

    const refusedForOutside = deps({
      adapters: [adapter({ judge: operatorAdapterJudge })],
      account: () => ({
        usable: false,
        reason: "accounts-refused-for-turn",
        message: "account refused for outside turn",
      }),
      resolveApiKey: async () => undefined,
    });

    // Stricter outside turn must not reuse the operator-prepared key.
    await expect(
      runInTurnUseScope({ outside: true, unattended: false }, () =>
        judge(
          { state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared: preparedInOperatorTurn },
          refusedForOutside,
        ),
      ),
    ).rejects.toMatchObject({
      kind: "not_connected",
      message: expect.stringContaining("account refused for outside turn"),
    });

    // Stricter unattended turn must not reuse an attended-prepared key either.
    await expect(
      runInTurnUseScope({ outside: false, unattended: true }, () =>
        judge(
          { state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared: preparedInOperatorTurn },
          refusedForOutside,
        ),
      ),
    ).rejects.toMatchObject({
      kind: "not_connected",
      message: expect.stringContaining("account refused for outside turn"),
    });
    expect(operatorAdapterJudge).not.toHaveBeenCalled();

    // A target prepared inside an outside turn IS safe to reuse in that outside turn (and in an operator turn).
    const outsideKeyFn = vi.fn(async () => "k-outside");
    const outsideAdapterJudge = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { refund: { type: "noul" as const, noul: 0.88 } },
    }));
    const preparedInOutsideTurn = await runInTurnUseScope({ outside: true, unattended: false }, () =>
      prepareJudgeTarget(
        { model: "typesafe/jev-1.13.0", automatic: true },
        deps({
          adapters: [adapter({ judge: outsideAdapterJudge })],
          resolveApiKey: outsideKeyFn, // secret-scan-ok: test stub
        }),
      ),
    );
    await runInTurnUseScope({ outside: true, unattended: false }, () =>
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared: preparedInOutsideTurn }),
    );
    await runInTurnUseScope({ outside: false, unattended: false }, () =>
      judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared: preparedInOutsideTurn }),
    );
    expect(outsideKeyFn).toHaveBeenCalledTimes(1);
    expect(outsideAdapterJudge).toHaveBeenCalledTimes(2);
  });

  it("never reuses a target prepared on one pool's account in a turn that pays from another", async () => {
    for (const [preparedOn, usedOn] of [
      ["g1", "default"],
      ["default", "g1"],
      [undefined, "g1"],
    ] as const) {
      const preparedJudge = vi.fn(async ({ model }: { model: string }) => ({
        model,
        answers: { refund: { type: "noul" as const, noul: 0.99 } },
      }));
      const prepared = await runInTurnUseScope(
        { outside: false, unattended: false, ...(preparedOn ? { poolId: preparedOn } : {}) },
        () =>
          prepareJudgeTarget(
            { model: "typesafe/jev-1.13.0", automatic: true },
            deps({ adapters: [adapter({ judge: preparedJudge })], resolveApiKey: async () => "k-prepared-pool" }),
          ),
      );
      const refusedInPool = deps({
        adapters: [adapter({ judge: preparedJudge })],
        account: () => ({ usable: false, reason: "accounts-refused-for-turn", message: "not in this chat's pool" }),
        resolveApiKey: async () => undefined,
      });
      await expect(
        runInTurnUseScope({ outside: false, unattended: false, poolId: usedOn }, () =>
          judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared }, refusedInPool),
        ),
      ).rejects.toMatchObject({ kind: "not_connected", message: expect.stringContaining("not in this chat's pool") });
      expect(preparedJudge).not.toHaveBeenCalled();
    }

    // The same pool reuses it; a target prepared with no pool known reads as Default and serves a Default turn.
    for (const [preparedOn, usedOn] of [
      ["g1", "g1"],
      [undefined, "default"],
    ] as const) {
      const keyFn = vi.fn(async () => "k-same-pool");
      const prepared = await runInTurnUseScope(
        { outside: false, unattended: false, ...(preparedOn ? { poolId: preparedOn } : {}) },
        () => prepareJudgeTarget({ model: "typesafe/jev-1.13.0", automatic: true }, deps({ resolveApiKey: keyFn })),
      );
      await runInTurnUseScope({ outside: false, unattended: false, poolId: usedOn }, () =>
        judge({ state, questions, model: "typesafe/jev-1.13.0", automatic: true, prepared }),
      );
      expect(keyFn).toHaveBeenCalledTimes(1);
    }
  });

  it("prepares on the turn's pool, and on the pool a caller names only when no turn carries one", async () => {
    const prep = (poolId?: string) =>
      prepareJudgeTarget(
        { model: "typesafe/jev-1.13.0", automatic: true, ...(poolId ? { poolId } : {}) },
        deps({ resolveApiKey: async () => "k-pool" }),
      );
    expect((await prep("g1")).poolId).toBe("g1");
    expect((await runInTurnUseScope({ outside: false, unattended: false, poolId: "g1" }, () => prep("x"))).poolId).toBe(
      "g1",
    );
    expect(
      (await runInTurnUseScope({ outside: false, unattended: false, poolId: "default" }, () => prep("g1"))).poolId,
    ).toBe("default");
  });

  it("ignores prepared targets on unpinned calls so chain fallback still reaches the next candidate", async () => {
    const failingPrimary = adapter({
      provider: "primary",
      judge: vi.fn(async () => {
        throw new JudgementError("transient", "primary unavailable");
      }),
    });
    const healthyBackup = adapter({
      provider: "backup",
      judge: vi.fn(async ({ model }: { model: string }) => ({
        model,
        answers: { refund: { type: "noul" as const, noul: 0.77 } },
      })),
    });
    const twoProviderDeps = deps({
      chain: () => ["primary/judge-1", "backup/judge-2"],
      adapters: [failingPrimary, healthyBackup],
    });
    const preparedPrimary = await prepareJudgeTarget({ model: "primary/judge-1" }, twoProviderDeps);
    const result = await judge({ state, questions, prepared: preparedPrimary, retries: false }, twoProviderDeps);
    expect(result).toMatchObject({ provider: "backup", model: "judge-2" });
  });

  it("records synchronous judge setup time under the judge:setup loop-holder name", async () => {
    takeBusiestLoopHolderSinceLastRead(); // drain any prior window
    const slowChain = () => {
      const until = Date.now() + 5;
      while (Date.now() < until) {
        // intentional short sync spin to cross the >= 1 ms loop-holder threshold
      }
      return ["typesafe/jev-1.13.0"];
    };
    await prepareJudgeTarget({ model: "typesafe/jev-1.13.0" }, deps({ chain: slowChain }));
    const busiest = takeBusiestLoopHolderSinceLastRead();
    expect(busiest).not.toBeNull();
    expect(busiest?.name).toBe("judge:setup");
    expect(busiest?.holds).toBeGreaterThanOrEqual(1);
    expect(busiest?.ms).toBeGreaterThanOrEqual(1);
  });
});
