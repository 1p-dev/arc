// The scriptable half of the harness: exact chunk counts, the mid-turn pause
// and its echo, a malformed body, and a one-shot 429 that carries Retry-After
// without holding the key down. Kept out of server.test.ts so the two files can
// be worked on independently.

import { afterEach, describe, expect, it } from "vitest";
import {
  HARNESS_NO_NEW_MESSAGES,
  TestHarnessState,
  midTurnPauseSteps,
  parseTestHarnessScenario,
  type TestHarnessStep,
} from "./scenario.js";
import { createTestHarnessServer, echoNewMessagesText, type TestHarnessServerHandle } from "./server.js";

const handles: TestHarnessServerHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    if (!handle.server.listening) {
      continue;
    }
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  }
});

async function start(): Promise<{ handle: TestHarnessServerHandle; origin: string }> {
  const handle = createTestHarnessServer();
  handles.push(handle);
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const address = handle.server.address();
  if (!address || typeof address === "string") {
    throw new Error("server has no address");
  }
  return { handle, origin: `http://127.0.0.1:${address.port}` };
}

async function putScenario(origin: string, id: string, steps: TestHarnessStep[]): Promise<void> {
  const response = await fetch(`${origin}/control/scenarios/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  expect(response.status).toBe(201);
}

async function post(origin: string, path: string, body: unknown, sessionId: string): Promise<Response> {
  return await fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-player-one-harness-session": sessionId,
    },
    body: JSON.stringify(body),
  });
}

/** Every `data:` payload of an SSE response, parsed, `[DONE]` dropped. */
async function sseEvents(response: Response): Promise<Record<string, any>[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6).trim())
    .filter((payload) => payload && payload !== "[DONE]")
    .map((payload) => JSON.parse(payload) as Record<string, any>);
}

describe("exact chunk counts", () => {
  it("bounds chunks on the way in and rejects a non-positive count", () => {
    expect(parseTestHarnessScenario({ steps: [{ type: "text", text: "x", chunks: 500 }] }).steps[0]).toMatchObject({
      chunks: 100,
    });
    expect(() => parseTestHarnessScenario({ steps: [{ type: "text", text: "x", chunks: 0 }] })).toThrow(
      "positive integer",
    );
  });

  it("streams exactly N chunks on OpenAI Chat, and they rejoin to the text", async () => {
    const { origin } = await start();
    const text = "one two three four five six seven";
    await putScenario(origin, "session:chunks", [{ type: "text", text, chunks: 4, chunkDelayMs: 1 }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", stream: true, messages: [{ role: "user", content: "go" }] },
      "session:chunks",
    );
    const deltas = (await sseEvents(response))
      .map((event) => event.choices?.[0]?.delta?.content)
      .filter((value: unknown): value is string => typeof value === "string" && value.length > 0);

    expect(deltas).toHaveLength(4);
    expect(deltas.join("")).toBe(text);
  });

  it("streams exactly N chunks on Anthropic Messages", async () => {
    const { origin } = await start();
    const text = "alpha beta gamma delta";
    await putScenario(origin, "session:chunks-anthropic", [{ type: "text", text, chunks: 3 }]);

    const response = await post(
      origin,
      "/v1/messages",
      { model: "anthropic-128k", stream: true, messages: [{ role: "user", content: "go" }] },
      "session:chunks-anthropic",
    );
    const deltas = (await sseEvents(response))
      .map((event) => (event.type === "content_block_delta" ? event.delta?.text : undefined))
      .filter((value: unknown): value is string => typeof value === "string" && value.length > 0);

    expect(deltas).toHaveLength(3);
    expect(deltas.join("")).toBe(text);
  });

  it("still splits on whitespace when only chunkDelayMs is set", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:legacy-chunks", [{ type: "text", text: "a b c", chunkDelayMs: 1 }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", stream: true, messages: [{ role: "user", content: "go" }] },
      "session:legacy-chunks",
    );
    const deltas = (await sseEvents(response))
      .map((event) => event.choices?.[0]?.delta?.content)
      .filter((value: unknown): value is string => typeof value === "string" && value.length > 0);

    expect(deltas).toEqual(["a", " ", "b", " ", "c"]);
  });
});

describe("what counts as a new message", () => {
  it("is a multiset difference, so a message repeated once more than before is new", () => {
    expect(echoNewMessagesText(["a", "b"], ["a"])).toBe("b");
    expect(echoNewMessagesText(["a", "a"], ["a"])).toBe("a");
    expect(echoNewMessagesText(["a"], ["a", "a"])).toBe(HARNESS_NO_NEW_MESSAGES);
    expect(echoNewMessagesText([], [])).toBe(HARNESS_NO_NEW_MESSAGES);
  });

  it("bounds one very long delivery", () => {
    expect(echoNewMessagesText(["x".repeat(20_000)], []).length).toBe(8_000);
  });
});

describe("the mid-turn pause and its echo", () => {
  it("builds the pause as a delayed tool call followed by the echo", () => {
    expect(midTurnPauseSteps({ durationMs: 1500 })).toEqual([
      { type: "tool_call", name: "harness_pause", arguments: { reason: "mid-turn pause" }, delayMs: 1500 },
      { type: "echo_new_messages" },
    ]);
    expect(midTurnPauseSteps({ durationMs: 200, toolName: "read", toolArguments: { path: "x" } })[0]).toMatchObject({
      name: "read",
      arguments: { path: "x" },
      delayMs: 200,
    });
  });

  it("holds the request open for the pause before answering", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:pause", midTurnPauseSteps({ durationMs: 150 }));

    const started = Date.now();
    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:pause",
    );
    const elapsed = Date.now() - started;
    const body = await response.json();

    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(body.choices[0].message.tool_calls[0].function.name).toBe("harness_pause");
  });

  it("echoes only the user messages that arrived after the pause started", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:steer", midTurnPauseSteps({ durationMs: 0 }));

    await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "the original turn" }] },
      "session:steer",
    );
    const second = await post(
      origin,
      "/v1/chat/completions",
      {
        model: "chat-128k",
        messages: [
          { role: "user", content: "the original turn" },
          { role: "assistant", content: "", tool_calls: [] },
          { role: "tool", content: "paused" },
          { role: "user", content: "[Mid-turn message] the team-chat delivery" },
        ],
      },
      "session:steer",
    );
    const text: string = (await second.json()).choices[0].message.content;

    expect(text).toContain("the team-chat delivery");
    expect(text).not.toContain("the original turn");
  });

  it("says so plainly when nothing arrived during the pause", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:no-steer", midTurnPauseSteps({ durationMs: 0 }));

    await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "only turn" }] },
      "session:no-steer",
    );
    const second = await post(
      origin,
      "/v1/chat/completions",
      {
        model: "chat-128k",
        messages: [
          { role: "user", content: "only turn" },
          { role: "tool", content: "paused" },
        ],
      },
      "session:no-steer",
    );

    expect((await second.json()).choices[0].message.content).toBe(HARNESS_NO_NEW_MESSAGES);
  });

  it("echoes on the Anthropic wire too", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:steer-anthropic", [
      { type: "text", text: "first" },
      { type: "echo_new_messages" },
    ]);

    await post(
      origin,
      "/v1/messages",
      { model: "anthropic-128k", stream: false, messages: [{ role: "user", content: "first turn" }] },
      "session:steer-anthropic",
    );
    const second = await post(
      origin,
      "/v1/messages",
      {
        model: "anthropic-128k",
        stream: false,
        messages: [
          { role: "user", content: "first turn" },
          { role: "user", content: [{ type: "text", text: "arrived late" }] },
        ],
      },
      "session:steer-anthropic",
    );

    expect((await second.json()).content[0].text).toBe("arrived late");
  });
});

describe("a malformed body", () => {
  it("returns a 200 whose body is not JSON", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:bad-json", [{ type: "malformed_body", shape: "invalid-json" }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:bad-json",
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(() => JSON.parse(text)).toThrow();
  });

  it("returns valid JSON that carries none of the fields the client needs", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:bad-shape", [{ type: "malformed_body", shape: "wrong-schema" }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:bad-shape",
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.choices).toBeUndefined();
    expect(body.error).toBeUndefined();
  });

  it("returns an empty body", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:empty-body", [{ type: "malformed_body", shape: "empty" }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:empty-body",
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("records the shape it served on the capture", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:bad-capture", [{ type: "malformed_body", shape: "invalid-json" }]);
    await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:bad-capture",
    );

    const captures = await (
      await fetch(`${origin}/control/requests/${encodeURIComponent("session:bad-capture")}`)
    ).json();

    expect(captures.requests[0]).toMatchObject({ responseStatus: 200, responseCode: "malformed_body:invalid-json" });
  });
});

describe("a one-shot 429", () => {
  it("carries Retry-After and lets the very next request through", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:one-shot", [
      { type: "fail", status: 429, retryAfterSeconds: 7 },
      { type: "text", text: "second attempt served" },
    ]);

    const first = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:one-shot",
    );
    expect(first.status).toBe(429);
    expect(first.headers.get("retry-after")).toBe("7");

    const second = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:one-shot",
    );
    expect(second.status).toBe(200);
    expect((await second.json()).choices[0].message.content).toBe("second attempt served");
  });

  it("is not a cooldown: the control is that a cooldown step DOES hold the next request", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:cooldown-control", [
      { type: "cooldown", minutes: 5 },
      { type: "text", text: "never reached" },
    ]);

    const first = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:cooldown-control",
    );
    const second = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:cooldown-control",
    );

    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
  });

  it("keeps a scripted 429 with no retryAfterSeconds header-free", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:plain-429", [{ type: "fail", status: 429 }]);

    const response = await post(
      origin,
      "/v1/chat/completions",
      { model: "chat-128k", messages: [{ role: "user", content: "go" }] },
      "session:plain-429",
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeNull();
  });
});

describe("the scenario store still bounds what it accepts", () => {
  it("rejects an unknown step type and a bad malformed_body shape", () => {
    expect(() => parseTestHarnessScenario({ steps: [{ type: "nonsense" }] })).toThrow("not supported");
    expect(() => parseTestHarnessScenario({ steps: [{ type: "malformed_body", shape: "sideways" }] })).toThrow(
      "invalid-json",
    );
  });

  it("bounds retryAfterSeconds", () => {
    const parsed = parseTestHarnessScenario({
      steps: [{ type: "fail", status: 429, retryAfterSeconds: 999_999 }],
    });
    expect(parsed.steps[0]).toMatchObject({ retryAfterSeconds: 86_400 });
  });

  it("keeps captures per key bounded", () => {
    const state = new TestHarnessState();
    for (let index = 0; index < 120; index += 1) {
      state.recordCapture({ id: `capture-${index}` } as never, ["session:bounded"]);
    }
    expect(state.getCaptures("session:bounded")).toHaveLength(100);
  });
});
