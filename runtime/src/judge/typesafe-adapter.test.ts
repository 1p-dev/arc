import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { JudgementError } from "./types.js";
import { typeSafeJudgementAdapter } from "./typesafe-adapter.js";

const questions: JudgementQuestions = {
  kind: { type: "choice", instructions: "Which?", criteria: { a: "A", b: "B" } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
  refund: { type: "noul", instructions: "Refund asked?" },
};

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const call = (fetchFn: typeof fetch, model = "jev-1.13.0") =>
  typeSafeJudgementAdapter.judge({
    model,
    apiKey: "k",
    state: { text: "hello" },
    questions,
    signal: new AbortController().signal,
    fetchFn,
  });

describe("the TypeSafe judgment adapter", () => {
  it("puts the contract on TypeSafe's wire unchanged and reads typed answers back", async () => {
    const fetchFn = answering(200, {
      model: "jev-1.13.0",
      answers: {
        kind: { type: "choice", choice: "a", probabilities: { a: 0.9, b: 0.1 }, confidence: 0.8 },
        urgency: {
          type: "score",
          score: 0.7,
          probabilities: { "0": 0.3, "1": 0.7 },
          legend: { "0": "low", "1": "high" },
          confidence: 0.6,
        },
        refund: { type: "noul", noul: 0.02 },
      },
      usage: { input_tokens: 123, output_tokens: 45 },
    });
    const result = await call(fetchFn);
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
    expect(JSON.parse(init.body as string)).toEqual({ model: "jev-1.13.0", state: { text: "hello" }, questions });
    expect(result.answers.kind).toEqual({
      type: "choice",
      choice: "a",
      probabilities: { a: 0.9, b: 0.1 },
      confidence: 0.8,
    });
    expect(result.answers.refund).toEqual({ type: "noul", noul: 0.02 });
    expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 45 });
  });

  it("reports the version that served an alias, so a logged verdict names a real model", async () => {
    const fetchFn = answering(200, {
      model: "jev-1.13.0",
      answers: {
        kind: { type: "choice", choice: "a", probabilities: { a: 1, b: 0 }, confidence: 1 },
        urgency: { type: "score", score: 0, probabilities: { "0": 1, "1": 0 }, confidence: 1 },
        refund: { type: "noul", noul: 0.5 },
      },
    });
    expect((await call(fetchFn, "jev-latest")).model).toBe("jev-1.13.0");
  });

  it("never trusts an answer whose shape does not match its type", async () => {
    // The vendor SDK casts the body unchecked; a threshold compared against
    // `undefined` silently takes the wrong branch, so the adapter refuses.
    const fetchFn = answering(200, {
      answers: {
        kind: { type: "choice", choice: "a", probabilities: { a: "high" }, confidence: 1 },
        urgency: { type: "score", score: 1, probabilities: {}, confidence: 1 },
        refund: { type: "noul", noul: 0.1 },
      },
    });
    await expect(call(fetchFn)).rejects.toMatchObject({ kind: "bad_response" });
    await expect(call(answering(200, { answers: { kind: {}, urgency: {} } }))).rejects.toMatchObject({
      kind: "bad_response",
    });
  });

  it("maps TypeSafe's two error shapes and its statuses onto the service's failure kinds", async () => {
    const auth = { detail: { error_type: "authentication_error", message: "Cannot authenticate with the server." } };
    await expect(call(answering(401, auth))).rejects.toMatchObject({ kind: "auth", status: 401 });

    // Oversized: TypeSafe says only `max_tokens_exceeded`, so the adapter states the two limits.
    const tooBig = await call(answering(400, { detail: { error_type: "max_tokens_exceeded" } })).catch(
      (e: unknown) => e,
    );
    expect(tooBig).toBeInstanceOf(JudgementError);
    expect((tooBig as JudgementError).kind).toBe("invalid_request");
    expect((tooBig as JudgementError).message).toContain("64k");

    const validation = {
      detail: [{ type: "missing", loc: ["body", "questions", "a", "choice", "criteria"], msg: "Field required" }],
    };
    await expect(call(answering(422, validation))).rejects.toMatchObject({
      kind: "invalid_request",
      message: "TypeSafe: questions.a.choice.criteria: Field required",
    });

    for (const status of [429, 529, 503]) {
      await expect(call(answering(status, {}))).rejects.toMatchObject({ kind: "transient", status });
    }
  });

  it("reads a network failure as transient, never as a bad key", async () => {
    const failing = vi.fn(async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;
    await expect(call(failing)).rejects.toMatchObject({ kind: "transient" });
  });
});
