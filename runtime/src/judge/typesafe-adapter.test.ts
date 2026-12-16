import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { JudgementError } from "./types.js";
import { typeSafeEnvelopeAdapter } from "./typesafe-adapter.js";

/** TypeSafe's own Jev, as the judge builds it from TypeSafe's catalogue file (judge/wires.ts), on its connection's base. */
const typeSafeJudgementAdapter = typeSafeEnvelopeAdapter({ provider: "typesafe", vendor: "TypeSafe" });
const TYPESAFE_BASE = "https://api.typesafe.ai/v1";

const questions: JudgementQuestions = {
  kind: { type: "choice", instructions: "Which?", criteria: { a: "A", b: "B" } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
  refund: { type: "noul", instructions: "Refund asked?" },
};

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const call = (fetchFn: typeof fetch, model = "jev-1.13.0", baseUrl: string | undefined = TYPESAFE_BASE) =>
  typeSafeJudgementAdapter.judge({
    model,
    apiKey: "k",
    ...(baseUrl !== undefined ? { baseUrl } : {}),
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

    // Oversized: TypeSafe says only `max_tokens_exceeded`, so the adapter says what to do about it.
    const tooBig = await call(answering(400, { detail: { error_type: "max_tokens_exceeded" } })).catch(
      (e: unknown) => e,
    );
    expect(tooBig).toBeInstanceOf(JudgementError);
    expect((tooBig as JudgementError).kind).toBe("invalid_request");
    expect((tooBig as JudgementError).message).toBe(
      "TypeSafe: the request is too large for the model (max_tokens_exceeded). Send less state or fewer questions.",
    );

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

  it("posts to {base}/systemone on the connection's base, and nowhere when it names none", async () => {
    const ok = () =>
      answering(200, {
        answers: {
          kind: { type: "choice", choice: "a", probabilities: { a: 1, b: 0 }, confidence: 1 },
          urgency: { type: "score", score: 0, probabilities: { "0": 1, "1": 0 }, confidence: 1 },
          refund: { type: "noul", noul: 0.5 },
        },
      });
    for (const base of [
      "https://api.typesafe.ai/v1/",
      "https://api.typesafe.ai/v1//",
      "https://api.typesafe.ai/v1?x=1",
    ]) {
      const fetchFn = ok();
      await call(fetchFn, "jev-1.13.0", base);
      expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0], base).toBe(
        "https://api.typesafe.ai/v1/systemone",
      );
    }
    for (const base of ["", "api.typesafe.ai/v1"]) {
      const fetchFn = ok();
      await expect(call(fetchFn, "jev-1.13.0", base), base).rejects.toMatchObject({ kind: "not_connected" });
      expect(fetchFn).not.toHaveBeenCalled();
    }
    // A connection with no base at all: the request carries none.
    const fetchFn = ok();
    await expect(
      typeSafeJudgementAdapter.judge({
        model: "jev-1.13.0",
        apiKey: "k",
        state: "s",
        questions,
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toMatchObject({ kind: "not_connected" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("the envelope wire, read one way whoever serves it", () => {
  // TypeSafe documents none of these; OpenRouter, on the same wire, sends all three. Before the wire was one adapter,
  // TypeSafe's read a 402 or 404 as the caller's mistake and a refusal as an unreadable answer.
  it("reads a 402 as the account's and a 404 as a model that is gone, so the chain moves on", async () => {
    await expect(call(answering(402, { detail: { message: "Payment required" } }))).rejects.toMatchObject({
      kind: "account",
      status: 402,
      billing: true,
      message: "TypeSafe: Payment required",
    });
    await expect(call(answering(404, { detail: { message: "Model not found" } }))).rejects.toMatchObject({
      kind: "bad_response",
      status: 404,
    });
  });

  it("classifies out-of-credits messages as billing account failures even on 400, 403 or 429", async () => {
    const outOfCredits = {
      detail: {
        error_type: "insufficient_credits",
        message:
          "Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing",
      },
    };
    for (const status of [400, 402, 403, 429]) {
      await expect(call(answering(status, outOfCredits)), `HTTP ${status}`).rejects.toMatchObject({
        kind: "account",
        status,
        billing: true,
      });
    }
  });

  it("reads a refusal as the caller's to change, naming the question", async () => {
    const declined = {
      answers: {
        kind: { type: "choice", choice: "a", probabilities: { a: 1, b: 0 }, confidence: 1 },
        urgency: { type: "score", score: 0, probabilities: { "0": 1, "1": 0 }, confidence: 1 },
        refund: { type: "refusal" },
      },
    };
    await expect(call(answering(200, declined))).rejects.toMatchObject({
      kind: "invalid_request",
      message: 'TypeSafe declined to answer "refund"',
    });
  });
});
