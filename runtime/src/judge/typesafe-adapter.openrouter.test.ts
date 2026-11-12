import { describe, expect, it, vi } from "vitest";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { judgementAdapters } from "./judgement-providers.js";

/**
 * OpenRouter's decisions, on TypeSafe's envelope (typesafe-adapter.ts) at the
 * path its catalogue file names (`judgementPath: "/api/alpha/decisions"`): the
 * adapter is the one the judge builds from that file, with no code of
 * OpenRouter's own, on the base its connection names.
 */
const found = judgementAdapters({ endpoints: () => [] }).find((adapter) => adapter.provider === "openrouter");
if (!found) {
  throw new Error("the catalogue gives OpenRouter no decisions wire");
}
const openRouterJudgementAdapter = found;
const OPENROUTER_BASE = getKnownProvider("openrouter")?.baseUrl ?? "";

const questions: JudgementQuestions = {
  kind: { type: "choice", instructions: "Which?", criteria: { a: "A", b: "B" } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
  refund: { type: "noul", instructions: "Refund asked?" },
};

const KEY = "sk-or-test-key"; // pragma: allowlist secret secret-scan-ok

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const call = (fetchFn: typeof fetch, baseUrl: string | undefined = OPENROUTER_BASE) =>
  openRouterJudgementAdapter.judge({
    model: "typesafe/jev-1.13",
    apiKey: KEY,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    state: { text: "hello" },
    questions,
    signal: new AbortController().signal,
    fetchFn,
  });

const okBody = {
  id: "gen-dec-1",
  model: "typesafe/jev-1.13-20260917",
  provider: "TypeSafe",
  answers: {
    kind: { type: "choice", choice: "a", probabilities: { a: 0.9, b: 0.1 }, confidence: 0.8 },
    urgency: {
      type: "score",
      score: 0.7,
      probabilities: { "0": 0.3, "1": 0.7 },
      legend: { "0": "low", "1": "high" },
      confidence: 0.6,
    },
    refund: { type: "noul", noul: 0.02, confidence: 0.9 },
  },
  usage: { input_tokens: 123, output_tokens: 0, cost: 0.000005, is_byok: false },
};

const sentUrl = (fetchFn: typeof fetch) =>
  ((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit])[0];

describe("OpenRouter's decisions on TypeSafe's envelope", () => {
  it("posts the contract's envelope to the alpha decisions path and reads typed answers back", async () => {
    const fetchFn = answering(200, okBody);
    const result = await call(fetchFn);
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      model: "typesafe/jev-1.13",
      state: { text: "hello" },
      questions,
    });
    expect(result.model).toBe("typesafe/jev-1.13-20260917");
    expect(result.answers.kind).toEqual({
      type: "choice",
      choice: "a",
      probabilities: { a: 0.9, b: 0.1 },
      confidence: 0.8,
    });
    expect(result.answers.urgency).toMatchObject({ type: "score", score: 0.7, legend: { "0": "low", "1": "high" } });
    expect(result.answers.refund).toEqual({ type: "noul", noul: 0.02 });
    expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 0 });
  });

  it("hangs the path off the connection's host, not its /api/v1 base, so an in-region host keeps its decisions", async () => {
    const cases: Array<[string, string]> = [
      ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/alpha/decisions"],
      ["https://eu.openrouter.ai/api/v1/", "https://eu.openrouter.ai/api/alpha/decisions"],
      ["https://openrouter.ai", "https://openrouter.ai/api/alpha/decisions"],
    ];
    for (const [baseUrl, expected] of cases) {
      const fetchFn = answering(200, okBody);
      await call(fetchFn, baseUrl);
      expect(sentUrl(fetchFn), baseUrl).toBe(expected);
    }
    // No base, or one that is not an address: nothing is sent, and the key goes nowhere.
    for (const baseUrl of ["", "not a url"]) {
      const fetchFn = answering(200, okBody);
      await expect(call(fetchFn, baseUrl), baseUrl).rejects.toMatchObject({ kind: "not_connected" });
      expect(fetchFn).not.toHaveBeenCalled();
    }
    const fetchFn = answering(200, okBody);
    await expect(
      openRouterJudgementAdapter.judge({
        model: "typesafe/jev-1.13",
        apiKey: KEY,
        state: "s",
        questions,
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toMatchObject({ kind: "not_connected" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("never trusts an answer whose shape does not match its type, or a question left unanswered", async () => {
    const bent = {
      ...okBody,
      answers: { ...okBody.answers, kind: { type: "choice", choice: "a", probabilities: { a: "high" } } },
    };
    await expect(call(answering(200, bent))).rejects.toMatchObject({ kind: "bad_response" });
    const short = Object.fromEntries(Object.entries(okBody.answers).filter(([id]) => id !== "refund"));
    await expect(call(answering(200, { ...okBody, answers: short }))).rejects.toMatchObject({
      kind: "bad_response",
      message: 'OpenRouter returned no answer for "refund"',
    });
    await expect(call(answering(200, { ...okBody, answers: undefined }))).rejects.toMatchObject({
      kind: "bad_response",
      message: "OpenRouter returned no answers",
    });
  });

  it("names a question the provider declined, instead of calling its answer unreadable", async () => {
    const declined = { ...okBody, answers: { ...okBody.answers, refund: { type: "refusal" } } };
    await expect(call(answering(200, declined))).rejects.toMatchObject({
      kind: "invalid_request",
      message: 'OpenRouter declined to answer "refund"',
    });
  });

  it("maps OpenRouter's error body and statuses onto the service's failure kinds", async () => {
    const error = (code: number, message: string) => ({ error: { code, message, metadata: {} }, user_id: "u" });

    // Out of credits is the account's to fix, and the chain moves on to the next decision model.
    await expect(call(answering(402, error(402, "Insufficient credits")))).rejects.toMatchObject({
      kind: "account",
      status: 402,
      message: "OpenRouter: Insufficient credits",
    });
    for (const status of [401, 403]) {
      await expect(call(answering(status, error(status, "No auth credentials found")))).rejects.toMatchObject({
        kind: "auth",
        status,
        message: "OpenRouter: No auth credentials found",
      });
    }
    for (const status of [429, 500, 502, 503, 524, 529]) {
      await expect(call(answering(status, error(status, "busy")))).rejects.toMatchObject({
        kind: "transient",
        status,
      });
    }
    // A retired model or a moved alpha path is not the caller's mistake: another decision model can cover it.
    await expect(call(answering(404, error(404, "No endpoints found")))).rejects.toMatchObject({
      kind: "bad_response",
      status: 404,
    });
    for (const status of [400, 413]) {
      await expect(call(answering(status, error(status, "questions: too large")))).rejects.toMatchObject({
        kind: "invalid_request",
        status,
        message: "OpenRouter: questions: too large",
      });
    }
    // A body without OpenRouter's shape still fails with the status.
    await expect(call(answering(400, "nope"))).rejects.toMatchObject({
      kind: "invalid_request",
      message: "OpenRouter: HTTP 400",
    });
    await expect(call(answering(402, {}))).rejects.toMatchObject({ kind: "account", message: "OpenRouter: HTTP 402" });
  });

  it("reads a network failure as transient and strikes the key from the library's own text", async () => {
    const failing = vi.fn(async () => {
      throw new Error(`bad header value ${KEY}`);
    }) as unknown as typeof fetch;
    const failure = await call(failing).catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: "transient" });
    expect((failure as Error).message).toContain("could not reach OpenRouter");
    expect((failure as Error).message).not.toContain(KEY);
  });
});
