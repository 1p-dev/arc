import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { curatedJudgementChain, curatedJudgementOptInRefs } from "../catalog/curated-models.js";
import { judgementChain } from "./judgement-providers.js";
import { judge, judgementAdapterProviders, resolveJudgementTarget, type JudgeServiceDeps } from "./service.js";
import type { JudgementAdapter } from "./types.js";

// A chat model that can also judge (OpenAI's gpt-6-luna) is an opt-in: graded
// `judgement: "limited"`, never in the chain, reached only by an exact pin or choice.

const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };

function adapter(provider: string, judgeFn?: JudgementAdapter["judge"]): JudgementAdapter {
  return {
    provider,
    supports: ["choice", "score", "noul"],
    judge: judgeFn ?? (async ({ model }) => ({ model, answers: { refund: { type: "noul" as const, noul: 0.9 } } })),
  };
}

function deps(overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
  return {
    chain: () => ["specialist/judge-1"],
    optIns: () => ["generalist/chat-1"],
    adapters: [adapter("specialist"), adapter("generalist")],
    isConnected: () => true,
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => undefined,
    sleep: async () => {},
    now: () => 0,
    ...overrides,
  };
}

const placing = (...routable: string[]): Partial<JudgeServiceDeps> => ({
  kindLists: () => ({ routable, notRoutable: [] }),
});

describe("`limited` judgement models outside the chain", () => {
  it("are never taken unasked while the chain leaves them out", () => {
    expect(resolveJudgementTarget({}, deps())).toEqual({ provider: "specialist", model: "judge-1" });
    // With the specialist gone there is no default at all, though the generalist is connected.
    expect(resolveJudgementTarget({}, deps({ chain: () => [] }))).toBeNull();
    expect(resolveJudgementTarget({}, deps({ isConnected: (provider) => provider === "generalist" }))).toBeNull();
  });

  it("answer when a call pins them exactly, by ref or by bare id", () => {
    expect(resolveJudgementTarget({ model: "generalist/chat-1" }, deps())).toEqual({
      provider: "generalist",
      model: "chat-1",
    });
    expect(resolveJudgementTarget({ model: "chat-1" }, deps())).toEqual({ provider: "generalist", model: "chat-1" });
    expect(resolveJudgementTarget({ model: "generalist/chat-1" }, deps({ chain: () => [] }))).toEqual({
      provider: "generalist",
      model: "chat-1",
    });
  });

  it("are never handed to another vendor by a bare-id pin, even when their own provider is unusable", () => {
    const generalistOff = deps({ isConnected: (provider) => provider !== "generalist" });
    expect(resolveJudgementTarget({ model: "chat-1" }, generalistOff)).toBeNull();
    // An ordinary bare id still falls to the chain, as it always did.
    expect(resolveJudgementTarget({ model: "judge-2" }, generalistOff)).toEqual({
      provider: "specialist",
      model: "judge-2",
    });
  });

  it("refuse a pin that names another model of their provider, which the Decisions endpoint would reject", () => {
    expect(resolveJudgementTarget({ model: "generalist/chat-2" }, deps())).toBeNull();
    expect(resolveJudgementTarget({ model: "generalist/chat-2" }, deps({ chain: () => [] }))).toBeNull();
  });

  it("answer when the operator placed them first, and are not taken from the list when they sit in the Not routable one", () => {
    expect(resolveJudgementTarget({}, deps(placing("generalist/chat-1")))).toEqual({
      provider: "generalist",
      model: "chat-1",
    });
    // A row the provider does not offer is no row: the chain stands.
    expect(resolveJudgementTarget({}, deps(placing("generalist/chat-2")))).toEqual({
      provider: "specialist",
      model: "judge-1",
    });
    expect(
      resolveJudgementTarget({}, deps({ kindLists: () => ({ routable: [], notRoutable: ["generalist/chat-1"] }) })),
    ).toEqual({ provider: "specialist", model: "judge-1" });
  });

  it("follow the same account rules as the chain: not connected, switched off, no usable account", () => {
    const pin = { model: "generalist/chat-1" };
    expect(resolveJudgementTarget(pin, deps({ isConnected: (provider) => provider !== "generalist" }))).toBeNull();
    expect(resolveJudgementTarget(pin, deps({ isSwitchedOff: (provider) => provider === "generalist" }))).toBeNull();
    expect(
      resolveJudgementTarget(
        pin,
        deps({
          account: (provider) =>
            provider === "generalist" ? { usable: false, reason: "accounts-off" } : { usable: true },
        }),
      ),
    ).toBeNull();
    // A placed row on a provider the judge cannot use is passed over, as it is for any provider.
    expect(
      resolveJudgementTarget(
        {},
        deps({ ...placing("generalist/chat-1"), isSwitchedOff: (provider) => provider === "generalist" }),
      ),
    ).toEqual({ provider: "specialist", model: "judge-1" });
  });

  it("tell a caller its pin was refused, naming what is usable, instead of saying nothing is connected", async () => {
    const error = await judge({ state: { text: "hi" }, questions, model: "generalist/chat-2" }, deps()).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "invalid_request" });
    expect((error as Error).message).toContain("Usable now: specialist/judge-1, generalist/chat-1");
    // With nothing usable at all it is still "not connected", which the tool turns into "use your own reasoning".
    await expect(
      judge({ state: { text: "hi" }, questions, model: "generalist/chat-1" }, deps({ isConnected: () => false })),
    ).rejects.toMatchObject({ kind: "not_connected" });
  });

  it("name a model once in the refusal when it is both a chain fallback and an opt-in", async () => {
    // OpenAI's gpt-6-luna is in the chain as the provider's fallback and in the opt-ins as a `limited` row.
    const both = deps({ chain: () => ["specialist/judge-1", "generalist/chat-1"] });
    // A pin on a provider the judge has no adapter for is refused, naming what is usable.
    const error = await judge({ state: { text: "hi" }, questions, model: "acme/judge-9" }, both).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "invalid_request" });
    const message = (error as Error).message;
    expect(message).toContain("Usable now: specialist/judge-1, generalist/chat-1");
    expect(message.split("generalist/chat-1")).toHaveLength(2);
  });

  it("run through their own adapter with their own provider's key", async () => {
    const judgeSpy = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { refund: { type: "noul" as const, noul: 0.9 } },
    }));
    const resolveApiKey = vi.fn(async (provider: string) => `key-of-${provider}`);
    const result = await judge(
      { state: { text: "hi" }, questions, model: "generalist/chat-1" },
      deps({ adapters: [adapter("specialist"), adapter("generalist", judgeSpy)], resolveApiKey }),
    );
    expect(result).toMatchObject({ provider: "generalist", model: "chat-1" });
    // Named by the pin: its account is chosen for decisions on purpose.
    expect(resolveApiKey).toHaveBeenCalledWith("generalist", undefined, {
      kind: "judgement",
      onPurpose: true,
      automatic: false,
      modelId: "chat-1",
    });
    expect(judgeSpy).toHaveBeenCalledOnce();
  });
});

describe("fallback judgement models in the shipped catalogue", () => {
  it("give a tenant holding only that provider's key a judge: the provider's first `limited` model", () => {
    const optIns = curatedJudgementOptInRefs();
    const first = optIns[0] ?? "";
    const provider = first.split("/")[0] ?? "";
    const real = deps({
      chain: () => judgementChain({ endpoints: () => [] }),
      optIns: curatedJudgementOptInRefs,
      adapters: judgementAdapterProviders().map((id) => adapter(id)),
      isConnected: (id) => id === provider,
    });
    expect(resolveJudgementTarget({}, real)).toEqual({ provider, model: first.slice(provider.length + 1) });
  });

  it("each have an adapter, never lead the native chain, and sit after it in the judge's chain", () => {
    const optIns = curatedJudgementOptInRefs();
    expect(optIns.length).toBeGreaterThan(0);
    const native = curatedJudgementChain();
    const chain = judgementChain({ endpoints: () => [] });
    expect(chain.slice(0, native.length)).toEqual(native);
    for (const ref of optIns) {
      expect(judgementAdapterProviders(), ref).toContain(ref.slice(0, ref.indexOf("/")));
      expect(native.includes(ref), `${ref} must not lead the native chain`).toBe(false);
    }
    for (const ref of chain.slice(native.length)) {
      expect(optIns, `${ref} is a fallback`).toContain(ref);
    }
  });
});
