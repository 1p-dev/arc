import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { googleDecisionsAdapter } from "./google-adapter.js";
import type { JudgementError } from "./types.js";

/** Gemini Decision through the Gemini API, as the judge builds it from Google's catalogue file (judge/wires.ts). */
const googleJudgementAdapter = googleDecisionsAdapter({ provider: "google", vendor: "Google" });
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

const questions: JudgementQuestions = {
  kind: { type: "choice", instructions: "Which?", criteria: { a: "A", b: null } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
  refund: { type: "noul", instructions: "Refund asked?" },
};

const KEY = "AIzaSyTestKeyNotReal0000000000000000000"; // pragma: allowlist secret secret-scan-ok

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const call = (
  fetchFn: typeof fetch,
  extra: { baseUrl?: string; state?: unknown; questions?: JudgementQuestions } = {},
) =>
  googleJudgementAdapter.judge({
    model: "gemini-decision-1",
    apiKey: KEY,
    baseUrl: "baseUrl" in extra ? extra.baseUrl : GEMINI_BASE,
    state: (extra.state ?? { text: "hello" }) as never,
    questions: extra.questions ?? questions,
    signal: new AbortController().signal,
    fetchFn,
  });

const okBody = {
  answers: {
    q0: { type: "choice", choice: "a", probabilities: { a: 0.9, b: 0.1 }, confidence: 0.9 },
    q1: {
      type: "score",
      score: 0.7,
      probabilities: { "0": 0.3, "1": 0.7 },
      legend: { "0": "low", "1": "high" },
      confidence: 0.7,
    },
    q2: { type: "noul", noul: 0.02, confidence: 0.98 },
  },
  usage: {
    total_input_tokens: 123,
    input_tokens_by_modality: [{ modality: "text", tokens: 123 }],
    total_output_tokens: 0,
    total_tokens: 123,
  },
};

const sent = (fetchFn: typeof fetch) =>
  (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];

describe("the Google judgment adapter", () => {
  it("posts Google's request to the Gemini API's decisions path and reads typed answers back by question", async () => {
    const fetchFn = answering(200, okBody);
    const result = await call(fetchFn);
    const [url, init] = sent(fetchFn);
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "x-goog-api-key": KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    // The state is JSON text, the question keys are positional, a null option meaning is an empty description.
    expect(JSON.parse(init.body as string)).toEqual({
      model: "gemini-decision-1",
      input: '{"text":"hello"}',
      questions: {
        q0: { type: "choice", instructions: "Which?", criteria: { a: "A", b: "" } },
        q1: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
        q2: { type: "noul", instructions: "Refund asked?" },
      },
    });
    expect(result.model).toBe("gemini-decision-1");
    expect(result.answers.kind).toEqual({
      type: "choice",
      choice: "a",
      probabilities: { a: 0.9, b: 0.1 },
      confidence: 0.9,
    });
    expect(result.answers.urgency).toMatchObject({ type: "score", score: 0.7, legend: { "0": "low", "1": "high" } });
    expect(result.answers.refund).toEqual({ type: "noul", noul: 0.02 });
    expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 0 });
  });

  it("sends text state as the input itself, and takes the connection's base with its version path", async () => {
    const cases: Array<[string, string]> = [
      [GEMINI_BASE, "https://generativelanguage.googleapis.com/v1beta/decisions"],
      [
        "https://generativelanguage.googleapis.com/v1beta/",
        "https://generativelanguage.googleapis.com/v1beta/decisions",
      ],
      ["https://proxy.example/gemini/v1beta", "https://proxy.example/gemini/v1beta/decisions"],
    ];
    for (const [baseUrl, expected] of cases) {
      const fetchFn = answering(200, okBody);
      await call(fetchFn, { baseUrl, state: "The mug arrived cracked." });
      expect(sent(fetchFn)[0], baseUrl).toBe(expected);
      expect(JSON.parse(sent(fetchFn)[1].body as string).input).toBe("The mug arrived cracked.");
    }
    // No base: nothing is sent, and the key goes nowhere.
    for (const baseUrl of [undefined, ""]) {
      const fetchFn = answering(200, okBody);
      await expect(call(fetchFn, { baseUrl }), String(baseUrl)).rejects.toMatchObject({ kind: "not_connected" });
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it("never shows the model a caller's question id, and keeps ids Google's key rule would refuse out of the wire", async () => {
    // Parsed, so `__proto__` is an own key here as it is in a request that came off the wire.
    const odd = JSON.parse(`{
      "is this a refund? (yes/no)": { "type": "noul", "instructions": "Refund?" },
      "naïve ${"x".repeat(80)}": { "type": "choice", "instructions": "Pick", "criteria": { "__proto__": "p", "b": "b" } }
    }`) as JudgementQuestions;
    const fetchFn = answering(200, {
      answers: {
        q0: { type: "noul", noul: 0.4, confidence: 0.6 },
        q1: { type: "choice", choice: "b", probabilities: JSON.parse('{"__proto__":0.1,"b":0.9}'), confidence: 0.9 },
      },
    });
    const result = await call(fetchFn, { questions: odd });
    const wire = JSON.parse(sent(fetchFn)[1].body as string) as { questions: Record<string, { criteria?: object }> };
    expect(Object.keys(wire.questions)).toEqual(["q0", "q1"]);
    // The option id is shown to the model, as an own key and not the prototype.
    expect(Object.keys(wire.questions.q1.criteria ?? {})).toEqual(["__proto__", "b"]);
    expect(Object.keys(result.answers)).toEqual(Object.keys(odd));
    expect(Object.keys((result.answers[Object.keys(odd)[1]] as { probabilities: object }).probabilities)).toEqual([
      "__proto__",
      "b",
    ]);
  });

  it("sends a noul's true and false meanings as criteria when both are given, else in the instructions", async () => {
    const both: JudgementQuestions = {
      a: { type: "noul", instructions: "Defect?", criteria: { true: "broken", false: "preference" } },
      b: { type: "noul", instructions: "Defect?", criteria: { true: "broken" } },
      c: { type: "noul", instructions: "Defect?", criteria: { false: "preference" } },
    };
    const fetchFn = answering(200, {
      answers: Object.fromEntries([0, 1, 2].map((i) => [`q${i}`, { type: "noul", noul: 0.1, confidence: 0.9 }])),
    });
    await call(fetchFn, { questions: both });
    expect(JSON.parse(sent(fetchFn)[1].body as string).questions).toEqual({
      q0: {
        type: "noul",
        instructions: "Defect?",
        criteria: { true_description: "broken", false_description: "preference" },
      },
      q1: { type: "noul", instructions: "Defect?\nYes means: broken" },
      q2: { type: "noul", instructions: "Defect?\nNo means: preference" },
    });
  });

  it("writes structured instructions and meanings as JSON text, since Google takes text only", async () => {
    const structured: JudgementQuestions = {
      a: {
        type: "choice",
        instructions: { task: "route", rules: ["x"] },
        criteria: { billing: { when: "money" }, other: "else" },
      },
    };
    const fetchFn = answering(200, {
      answers: {
        q0: { type: "choice", choice: "other", probabilities: { billing: 0.2, other: 0.8 }, confidence: 0.8 },
      },
    });
    await call(fetchFn, { questions: structured });
    expect(JSON.parse(sent(fetchFn)[1].body as string).questions.q0).toEqual({
      type: "choice",
      instructions: '{"task":"route","rules":["x"]}',
      criteria: { billing: '{"when":"money"}', other: "else" },
    });
  });

  it("refuses a state that cannot be written as JSON before any call, as the caller's mistake", async () => {
    const fetchFn = answering(200, okBody);
    await expect(call(fetchFn, { state: { n: 1n } })).rejects.toMatchObject({ kind: "invalid_request" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("never trusts an answer whose shape does not match its type, or a question left unanswered", async () => {
    const bent = {
      ...okBody,
      answers: { ...okBody.answers, q0: { type: "choice", choice: "a", probabilities: { a: "high" } } },
    };
    await expect(call(answering(200, bent))).rejects.toMatchObject({ kind: "bad_response" });
    const short = { ...okBody, answers: { q0: okBody.answers.q0, q1: okBody.answers.q1 } };
    await expect(call(answering(200, short))).rejects.toMatchObject({
      kind: "bad_response",
      message: 'Google returned no answer for "refund"',
    });
    await expect(call(answering(200, { ...okBody, answers: undefined }))).rejects.toMatchObject({
      kind: "bad_response",
      message: "Google returned no answers",
    });
    // A well-formed answer of another type than its question is somebody else's answer.
    const swapped = { ...okBody, answers: { ...okBody.answers, q2: okBody.answers.q1 } };
    await expect(call(answering(200, swapped))).rejects.toMatchObject({
      kind: "bad_response",
      message: 'Google answered "refund" as a score, not a noul',
    });
  });

  it("takes the resolved model when Google names one, and reports no usage when it counts none", async () => {
    const named = await call(answering(200, { ...okBody, model: "gemini-decision-1-20261111", usage: undefined }));
    expect(named.model).toBe("gemini-decision-1-20261111");
    expect(named.usage).toBeUndefined();
  });

  it("maps Google's error codes and statuses onto the service's failure kinds", async () => {
    const error = (code: string, message: string) => ({ error: { code, message } });

    // The key is refused: the chain moves on, and the operator is told which provider.
    for (const [status, code] of [
      [401, "authentication"],
      [403, "permission_denied"],
    ] as const) {
      await expect(call(answering(status, error(code, "denied")))).rejects.toMatchObject({
        kind: "auth",
        status,
        message: "Google: denied",
      });
    }
    // The account cannot serve whatever the key: payment_required is billing;
    // failed_precondition, quota_exceeded and model_not_found stay account failures
    // without the billing flag so D-dc7429a35127 keeps quota/region errors out of billing.
    await expect(call(answering(402, error("payment_required", "no")))).rejects.toMatchObject({
      kind: "account",
      status: 402,
      billing: true,
    });
    for (const [status, code] of [
      [400, "failed_precondition"],
      [429, "quota_exceeded"],
      [404, "model_not_found"],
    ] as const) {
      const err = await call(answering(status, error(code, "no"))).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: "account", status });
      expect((err as JudgementError).billing).toBeUndefined();
    }
    // Billing text overrides 403/429 codes that do not name payment_required.
    for (const [status, code] of [
      [403, "permission_denied"],
      [429, "rate_limit_exceeded"],
    ] as const) {
      await expect(
        call(answering(status, error(code, "No remaining credits. Please add more credits."))),
        `HTTP ${status}`,
      ).rejects.toMatchObject({ kind: "account", status, billing: true });
    }
    // A per-minute limit and an outage pass.
    for (const [status, code] of [
      [429, "rate_limit_exceeded"],
      [429, "too_many_requests"],
      [500, "api_error"],
      [503, "service_unavailable"],
      [504, "deadline_exceeded"],
    ] as const) {
      await expect(call(answering(status, error(code, "busy")))).rejects.toMatchObject({ kind: "transient", status });
    }
    // A moved path is not the caller's mistake: another decision model can cover it.
    await expect(call(answering(404, error("not_found", "no path")))).rejects.toMatchObject({
      kind: "bad_response",
      status: 404,
    });
    // A request Google refuses, a blocked input among them, is the caller's to change.
    await expect(
      call(answering(400, error("safety", "Request blocked due to safety violations (harmful content)."))),
    ).rejects.toMatchObject({
      kind: "invalid_request",
      status: 400,
      message: "Google: Request blocked due to safety violations (harmful content).",
    });
    await expect(
      call(answering(400, error("invalid_request", "questions.q0: too many options"))),
    ).rejects.toMatchObject({
      kind: "invalid_request",
      message: "Google: questions.q0: too many options",
    });
    // A body without Google's shape still fails with the status.
    await expect(call(answering(400, "nope"))).rejects.toMatchObject({
      kind: "invalid_request",
      message: "Google: HTTP 400",
    });
  });

  it("reads Google's classic bad-key answer (the one its edge gave a deliberately invalid key) as an auth failure", async () => {
    // Observed on 2026-11-12: POST /v1beta/decisions with the key "not-a-real-key".
    const observed = {
      error: {
        code: 400,
        message: "API key not valid. Please pass a valid API key.",
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_INVALID",
            domain: "googleapis.com",
            metadata: { service: "generativelanguage.googleapis.com" },
          },
          {
            "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
            locale: "en-US",
            message: "API key not valid. Please pass a valid API key.",
          },
        ],
      },
    };
    await expect(call(answering(400, observed))).rejects.toMatchObject({
      kind: "auth",
      status: 400,
      message: "Google: API key not valid. Please pass a valid API key.",
    });
    // And with no key at all: 403 PERMISSION_DENIED.
    const keyless = { error: { code: 403, message: "Permission denied on the service.", status: "PERMISSION_DENIED" } };
    await expect(call(answering(403, keyless))).rejects.toMatchObject({ kind: "auth", status: 403 });
  });

  it("reads the classic status of an account problem the way it reads the documented code", async () => {
    const classic = (code: number, status: string) => ({ error: { code, message: "no", status } });
    await expect(call(answering(400, classic(400, "FAILED_PRECONDITION")))).rejects.toMatchObject({ kind: "account" });
    await expect(call(answering(429, classic(429, "RESOURCE_EXHAUSTED")))).rejects.toMatchObject({
      kind: "transient",
    });
    await expect(call(answering(400, classic(400, "INVALID_ARGUMENT")))).rejects.toMatchObject({
      kind: "invalid_request",
    });
  });

  it("reads a network failure as transient and strikes the key from the library's own text", async () => {
    const failing = vi.fn(async () => {
      throw new Error(`bad header value ${KEY}`);
    }) as unknown as typeof fetch;
    const failure = await call(failing).catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: "transient" });
    expect((failure as Error).message).toContain("could not reach Google");
    expect((failure as Error).message).not.toContain(KEY);
  });

  it("strikes the key from an error message that echoes it", async () => {
    const echoed = { error: { code: "invalid_request", message: `bad key ${KEY}` } };
    const failure = await call(answering(400, echoed)).catch((e: unknown) => e);
    expect((failure as Error).message).toBe("Google: bad key [key]");
  });
});
