import { describe, expect, it, vi } from "vitest";
import type { JudgementQuestions, JudgementState } from "../canon/judgement-contract.js";
import { judgementAdapters } from "./judgement-providers.js";
import { openAiDecisionsAdapter } from "./openai-adapter.js";
import { JudgementError } from "./types.js";

const questions: JudgementQuestions = {
  kind: { type: "choice", instructions: "Which?", criteria: { billing: "Payments", other: null } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["can wait", { says: "now" }] },
  refund: {
    type: "noul",
    instructions: "Refund asked?",
    criteria: { true: "they ask for money back", false: "they do not" },
  },
};

const answers = [
  {
    type: "choice",
    name: "q0",
    choice: "billing",
    probabilities: [
      { value: "billing", probability: 0.9 },
      { value: "other", probability: 0.1 },
    ],
    confidence: 0.8,
  },
  {
    type: "score",
    name: "q1",
    score: 0.7,
    probabilities: [
      { value: 0, label: "0", probability: 0.3 },
      { value: 1, label: "1", probability: 0.7 },
    ],
    confidence: 0.6,
  },
  { type: "predicate", name: "q2", probability: 0.02 },
];

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

/** OpenAI's own Decisions API, as the judge builds it from OpenAI's catalogue file (judge/wires.ts). */
const OPENAI_BASE = "https://api.openai.com/v1";
const openAiJudgementAdapter = openAiDecisionsAdapter({ provider: "openai", vendor: "OpenAI" });

const call = (
  fetchFn: typeof fetch,
  state: JudgementState = "hello",
  model = "gpt-6-luna",
  baseUrl: string = OPENAI_BASE,
) =>
  openAiJudgementAdapter.judge({
    model,
    apiKey: "k",
    state,
    questions,
    signal: new AbortController().signal,
    fetchFn,
    baseUrl,
  });

function sent(fetchFn: typeof fetch) {
  const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string) as Record<string, unknown> };
}

describe("the OpenAI judgement adapter", () => {
  it("puts the contract on the Decisions wire and reads typed answers back by position", async () => {
    const fetchFn = answering(200, {
      model: "gpt-6-luna",
      answers,
      usage: { input_tokens: 170, output_tokens: 0 },
    });
    const result = await call(fetchFn);
    const { url, init, body } = sent(fetchFn);
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
    expect(body.model).toBe("gpt-6-luna");
    expect(body.input).toBe("hello");
    // Ids never reach the model: each question goes as q0, q1, ... in order.
    expect(body.questions).toEqual([
      {
        type: "choice",
        name: "q0",
        instructions: "Which?",
        choices: [{ value: "billing", description: "Payments" }, { value: "other" }],
      },
      {
        type: "score",
        name: "q1",
        instructions: "How urgent?",
        levels: [
          { label: "0", description: "can wait" },
          { label: "1", description: '{"says":"now"}' },
        ],
      },
      {
        type: "predicate",
        name: "q2",
        instructions: "Refund asked?\nYes means: they ask for money back\nNo means: they do not",
      },
    ]);
    expect(result.model).toBe("gpt-6-luna");
    expect(result.usage).toEqual({ inputTokens: 170, outputTokens: 0 });
    expect(result.answers).toEqual({
      kind: { type: "choice", choice: "billing", probabilities: { billing: 0.9, other: 0.1 }, confidence: 0.8 },
      urgency: {
        type: "score",
        score: 0.7,
        probabilities: { "0": 0.3, "1": 0.7 },
        legend: { "0": "can wait", "1": '{"says":"now"}' },
        confidence: 0.6,
      },
      refund: { type: "noul", noul: 0.02 },
    });
  });

  it("sends an object or an array as one JSON part of a user message, and text as plain input", async () => {
    for (const state of [{ from: "a@b.c" }, [{ from: "a" }, { from: "b" }]]) {
      const fetchFn = answering(200, { answers });
      await call(fetchFn, state);
      expect(sent(fetchFn).body.input).toEqual([{ role: "user", content: [{ type: "input_json", data: state }] }]);
    }
  });

  it("sends to a configured base URL and falls back to the model it was asked for", async () => {
    const fetchFn = answering(200, { answers });
    const result = await call(fetchFn, "hello", "gpt-6-luna", "https://proxy.example/v1/");
    expect(sent(fetchFn).url).toBe("https://proxy.example/v1/decisions");
    expect(result.model).toBe("gpt-6-luna");
    expect(result.usage).toBeUndefined();
  });

  it("never trusts an answer whose shape does not match its question", async () => {
    // A noul answered by a choice, a missing answer and a malformed distribution are all refused.
    const swapped = [
      answers[0],
      answers[1],
      { type: "choice", name: "q2", choice: "x", probabilities: [], confidence: 1 },
    ];
    await expect(call(answering(200, { answers: swapped }))).rejects.toMatchObject({ kind: "bad_response" });
    await expect(call(answering(200, { answers: answers.slice(0, 2) }))).rejects.toMatchObject({
      kind: "bad_response",
    });
    const badProbability = [
      { ...answers[0], probabilities: [{ value: "billing", probability: "high" }] },
      answers[1],
      answers[2],
    ];
    await expect(call(answering(200, { answers: badProbability }))).rejects.toMatchObject({ kind: "bad_response" });
    await expect(call(answering(200, {}))).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("names a refused question and says what OpenAI gave", async () => {
    const refused = [answers[0], { type: "refusal", name: "q1", refusal: "cannot help with that" }, answers[2]];
    const error = await call(answering(200, { answers: refused })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JudgementError);
    expect((error as JudgementError).kind).toBe("invalid_request");
    expect((error as JudgementError).message).toContain('"urgency"');
    expect((error as JudgementError).message).toContain("cannot help with that");
  });

  it("maps OpenAI's error shape and statuses onto the service's failure kinds", async () => {
    const wrongKey = {
      error: { message: "Incorrect API key provided.", type: "invalid_request_error", code: "invalid_api_key" },
    };
    await expect(call(answering(401, wrongKey))).rejects.toMatchObject({
      kind: "auth",
      status: 401,
      message: "OpenAI: Incorrect API key provided.",
    });
    // A spent quota is a 429 that no retry mends: it reads as the account's problem, not a bad key.
    const spent = { error: { message: "You exceeded your current quota.", code: "insufficient_quota" } };
    await expect(call(answering(429, spent))).rejects.toMatchObject({ kind: "account", status: 429 });
    const billing = { error: { message: "Billing hard limit has been reached.", code: "billing_hard_limit_reached" } };
    await expect(call(answering(400, billing))).rejects.toMatchObject({ kind: "account", status: 400 });
    await expect(
      call(answering(429, { error: { message: "Slow down", code: "rate_limit_exceeded" } })),
    ).rejects.toMatchObject({
      kind: "transient",
      status: 429,
    });
    await expect(call(answering(503, {}))).rejects.toMatchObject({ kind: "transient", status: 503 });
    const noModel = {
      error: {
        message: "The model `gpt-6-sol` does not exist or you do not have access to it.",
        code: "model_not_found",
      },
    };
    await expect(call(answering(404, noModel), "hello", "gpt-6-sol")).rejects.toMatchObject({
      // A key whose project has no access to the model: the account's to fix.
      kind: "account",
      message: "OpenAI: The model `gpt-6-sol` does not exist or you do not have access to it.",
    });
    await expect(call(answering(400, {}))).rejects.toMatchObject({
      kind: "invalid_request",
      message: "OpenAI: HTTP 400",
    });
  });

  it("reads a gateway page that is not JSON as transient, not as a malformed request", async () => {
    const html = vi.fn(
      async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    ) as unknown as typeof fetch;
    await expect(call(html)).rejects.toMatchObject({ kind: "transient", status: 502, message: "OpenAI: HTTP 502" });
  });

  it("classifies billing text as a billing account failure even on 403 or 429 without a billing code", async () => {
    for (const [status, code] of [
      [403, "forbidden"],
      [429, "rate_limit_exceeded"],
    ] as const) {
      await expect(
        call(answering(status, { error: { code, message: "Please add more credits to continue." } })),
        `HTTP ${status}`,
      ).rejects.toMatchObject({ kind: "account", status, billing: true });
    }
  });

  it("never lets the API key reach an error message, even when the fetch library echoes it", async () => {
    const echoing = vi.fn(async () => {
      throw new TypeError('Headers.append: "Bearer k-secret-key" is an invalid header value.');
    }) as unknown as typeof fetch;
    const error = await openAiJudgementAdapter
      .judge({
        model: "gpt-6-luna",
        apiKey: "k-secret-key",
        baseUrl: OPENAI_BASE,
        state: "x",
        questions,
        signal: new AbortController().signal,
        fetchFn: echoing,
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JudgementError);
    expect((error as JudgementError).kind).toBe("transient");
    expect((error as JudgementError).message).not.toContain("k-secret-key");
    expect((error as JudgementError).message).toContain("[key]");
  });

  it("calls a state that cannot be written as JSON the caller's problem, not a transient failure to retry", async () => {
    const fetchFn = answering(200, { answers });
    await expect(call(fetchFn, { n: 1n } as unknown as JudgementState)).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("matches answers to questions by name, whatever order they come back in, and keeps a __proto__ id as a key", async () => {
    const hostile = JSON.parse(
      '{"__proto__": {"type": "noul", "instructions": "Odd id?"}, "kind": {"type": "choice", "instructions": "Which?", "criteria": {"__proto__": "odd", "x": "x"}}}',
    ) as JudgementQuestions;
    const fetchFn = answering(200, {
      answers: [
        {
          type: "choice",
          name: "q1",
          choice: "__proto__",
          probabilities: [
            { value: "__proto__", probability: 0.75 },
            { value: "x", probability: 0.25 },
          ],
          confidence: 0.5,
        },
        { type: "predicate", name: "q0", probability: 0.4 },
      ],
    });
    const result = await openAiJudgementAdapter.judge({
      model: "gpt-6-luna",
      apiKey: "k",
      baseUrl: OPENAI_BASE,
      state: "hello",
      questions: hostile,
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(Object.keys(result.answers).toSorted()).toEqual(["__proto__", "kind"]);
    expect(Object.getOwnPropertyDescriptor(result.answers, "__proto__")?.value).toEqual({ type: "noul", noul: 0.4 });
    const kind = result.answers.kind;
    expect(kind?.type === "choice" ? Object.keys(kind.probabilities).toSorted() : []).toEqual(["__proto__", "x"]);
  });

  it("reads a network failure as transient, never as a bad key", async () => {
    const failing = vi.fn(async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;
    await expect(call(failing)).rejects.toMatchObject({ kind: "transient" });
  });
});

describe("an adapter for another endpoint that speaks OpenAI's Decisions API", () => {
  const judgeWith = (adapter: ReturnType<typeof openAiDecisionsAdapter>, fetchFn: typeof fetch, baseUrl?: string) =>
    adapter.judge({
      model: "typesafe-ai/jev-1.13.0",
      apiKey: "k",
      state: "hello",
      questions,
      signal: new AbortController().signal,
      fetchFn,
      ...(baseUrl ? { baseUrl } : {}),
    });

  it("posts Vercel AI Gateway's decisions under /v1 of its connection's root, from its catalogue file alone", async () => {
    // The connection's base is the root, where the Messages API lives; the file's `judgementPath` is `/v1/decisions`.
    const adapter = judgementAdapters({ endpoints: () => [] }).find(
      (candidate) => candidate.provider === "vercel-ai-gateway",
    );
    if (!adapter) {
      throw new Error("the catalogue gives Vercel AI Gateway no decisions wire");
    }
    for (const base of [
      "https://ai-gateway.vercel.sh",
      "https://ai-gateway.vercel.sh/",
      "https://ai-gateway.vercel.sh/v1",
    ]) {
      const fetchFn = answering(200, { model: "typesafe-ai/jev-1.13.0", answers });
      const result = await judgeWith(adapter, fetchFn, base);
      expect(sent(fetchFn).url, base).toBe("https://ai-gateway.vercel.sh/v1/decisions");
      expect(sent(fetchFn).body.model).toBe("typesafe-ai/jev-1.13.0");
      expect(result.answers.kind).toMatchObject({ choice: "billing" });
    }
    await expect(
      judgeWith(adapter, answering(401, { error: { message: "bad key" } }), "https://ai-gateway.vercel.sh"),
    ).rejects.toMatchObject({ kind: "auth", message: "Vercel AI Gateway: bad key" });
  });

  it("posts to {base}/decisions on the connection's base, and names its vendor in a failure", async () => {
    const fetchFn = answering(401, { error: { message: "bad key", code: "invalid_api_key" } });
    const adapter = openAiDecisionsAdapter({ provider: "acme-decide", vendor: "acme-decide" });
    await expect(judgeWith(adapter, fetchFn, "https://decide.acme.example/v1/")).rejects.toMatchObject({
      kind: "auth",
      message: expect.stringMatching(/^acme-decide: /),
    });
    expect(sent(fetchFn).url).toBe("https://decide.acme.example/v1/decisions");
  });

  it("refuses to call anywhere when the connection names no endpoint, or one that is not an http address", async () => {
    const adapter = openAiDecisionsAdapter({ provider: "acme-decide", vendor: "acme-decide" });
    for (const base of [undefined, "", "not a url", "file:///etc/passwd", "javascript:alert(1)"]) {
      const fetchFn = answering(200, { answers });
      await expect(judgeWith(adapter, fetchFn, base), String(base)).rejects.toMatchObject({ kind: "not_connected" });
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });
});
