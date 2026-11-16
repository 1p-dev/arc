import { beforeEach, describe, expect, it, vi } from "vitest";
import { JudgementError } from "../../judge/types.js";

const service = vi.hoisted(() => ({ judge: vi.fn() }));
// Nothing is held for the operator's OK here: the agent-named refusal has its own test (judge/service.accounts.test.ts).
vi.mock("../../judge/service.js", () => ({
  judge: service.judge,
  agentNamedDecisionModelRefusal: () => undefined,
  productionDeps: () => ({}),
}));

const { createDecideTool } = await import("./decide-tool.js");

const args = {
  state: { text: "I want my money back." },
  questions: { refund: { type: "noul", instructions: "Does the sender ask for money back?" } },
};

async function run() {
  const tool = createDecideTool();
  const result = await tool.execute("call-1", args, new AbortController().signal, undefined as never);
  return result.details as Record<string, unknown>;
}

// An explicit implementation per case, replaced rather than reset: each case
// states exactly what the service does, and nothing carries over.
const answerWith = (value: unknown) => service.judge.mockImplementation(async () => value);
const failWith = (error: unknown) =>
  service.judge.mockImplementation(async () => {
    throw error;
  });

// Block body on purpose. `mockClear()` returns the mock, and vitest calls any
// function a `beforeEach` returns as that test's teardown: a one-line arrow here
// made vitest invoke the failing mock after each case and fail it with the
// mock's own error.
beforeEach(() => {
  service.judge.mockClear();
});

describe("the decide tool", () => {
  it("is named for the capability and says what it must never be used for", () => {
    const tool = createDecideTool();
    expect(tool.name).toBe("decide");
    expect(tool.description).toContain("never grant a permission");
    expect(tool.description).toContain("no arithmetic");
  });

  it("returns the answers with the provider and model that produced them", async () => {
    answerWith({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { refund: { type: "noul", noul: 0.98 } },
      latencyMs: 210,
    });
    expect(await run()).toMatchObject({
      status: "ok",
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { refund: { noul: 0.98 } },
    });
  });

  it("with no provider connected, tells the agent to reason for itself and not to pitch a vendor", async () => {
    // A customer without a judgement provider must never hear about one from us
    // unprompted. The tool stays callable (#91) and the remedy carries the rule.
    failWith(new JudgementError("not_connected", "no judgement provider is connected"));
    const details = await run();
    expect(details.status).toBe("error");
    const context = details.errorContext as { kind: string; remedy: string };
    expect(context.kind).toBe("config");
    expect(context.remedy).toContain("your own reasoning");
    expect(context.remedy).toContain("Do not suggest a decision model provider unless the user asked for one by name");
    expect(context.remedy).toContain("anyone can sign up");
    expect(context.remedy).not.toMatch(/invitation|private preview/);
  });

  it("marks an outage retriable and a malformed question fixable", async () => {
    failWith(new JudgementError("transient", "TypeSafe: HTTP 529", 529));
    expect((await run()).errorContext).toMatchObject({ kind: "transient", retriable: true });

    failWith(new JudgementError("invalid_request", "questions.refund.instructions: say what to judge"));
    const details = await run();
    expect(details.error).toContain("questions.refund.instructions");
    expect(details.errorContext).toMatchObject({ kind: "unsupported" });
  });

  it("tells the agent a spent quota or a missing model access is the account's to fix, not a key to reconnect", async () => {
    failWith(new JudgementError("account", "OpenAI: You exceeded your current quota.", 429));
    const context = (await run()).errorContext as { kind: string; remedy: string };
    expect(context.kind).toBe("config");
    expect(context.remedy).toContain("quota or billing");
    expect(context.remedy).not.toContain("reconnecting");
    expect(context.remedy).toContain("your own reasoning");
  });

  it("says a refused pin is the caller's to fix, naming the models that are usable", async () => {
    failWith(
      new JudgementError(
        "invalid_request",
        'the judge cannot use "openai/gpt-6-sol" here. Usable now: typesafe/jev-1.13.0',
      ),
    );
    const details = await run();
    expect(details.error).toContain("Usable now: typesafe/jev-1.13.0");
    expect((details.errorContext as { remedy: string }).remedy).toContain("the pinned model");
  });

  it("lets an unexpected failure surface rather than dressing it as a judgement error", async () => {
    failWith(new Error("boom"));
    await expect(run()).rejects.toThrow("boom");
  });
});
