/**
 * `sessions.harnessRequests.list` / `.read`: reading back what the scriptable
 * fixture was actually handed for one session.
 *
 * The pair is `sessions.modelCopy`'s twin from the other side of the wire, so
 * the pins are the same surface: the harness being off is its own answer rather
 * than an empty list, a listing is bounded, a request reads back with the
 * shared projection, and the Bearer token every provider request carries never
 * comes back out.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { TestHarnessState, type TestHarnessCapture } from "../../agents/test-harness/scenario.js";
import type { GatewayRequestContext, GatewayRequestHandler, RespondFn } from "./types.js";

const KEY = "agent:main:dashboard:harness";

const mocks = vi.hoisted(() => ({
  state: undefined as unknown,
}));

vi.mock("../../agents/test-harness/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/test-harness/registry.js")>();
  return {
    ...actual,
    // Whether a loopback server is listening is not what these pins are about:
    // the RPCs are handed a capture store, or nothing at all when the gate is off.
    testHarnessServerState: () => mocks.state,
  };
});

import { sessionsHandlers } from "./sessions.js";

afterEach(() => {
  mocks.state = undefined;
});

async function invoke(handler: GatewayRequestHandler, params: Record<string, unknown>) {
  const respond = vi.fn();
  await handler({
    req: { id: "sessions-harness-requests-test" } as never,
    params,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

function capture(overrides: Partial<TestHarnessCapture> & { id: string }): TestHarnessCapture {
  const body = overrides.body ?? {
    model: "chat-128k",
    messages: [{ role: "user", content: "what did you get" }],
  };
  return {
    receivedAt: "2026-09-06T09:00:00.000Z",
    protocol: "openai-chat",
    method: "POST",
    path: "/v1/chat/completions",
    headers: { authorization: "Bearer player-one-test-harness-local", "x-player-one-harness-session": KEY },
    rawHeaders: ["authorization", "Bearer player-one-test-harness-local"],
    rawBody: JSON.stringify(body),
    estimatedInputTokens: 12,
    ...overrides,
    body,
  } as TestHarnessCapture;
}

function seed(captures: TestHarnessCapture[]): void {
  const state = new TestHarnessState();
  for (const entry of captures) {
    state.recordCapture(entry, [KEY]);
  }
  mocks.state = state;
}

describe("sessions.harnessRequests.list", () => {
  it("says the harness is off rather than answering with an empty session", async () => {
    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.list"], { key: KEY });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ enabled: false, entries: [] }), undefined);
  });

  it("lists the newest requests with their listing fields and no payload", async () => {
    seed([
      capture({ id: "capture_one", scenarioId: KEY, scenarioStep: 0, responseStatus: 200, responseCode: undefined }),
      capture({ id: "capture_two", scenarioId: KEY, scenarioStep: 1, responseStatus: 429 }),
    ]);

    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.list"], { key: KEY });
    const payload = respond.mock.calls[0][1];

    expect(payload.enabled).toBe(true);
    expect(payload.entries.map((entry: { id: string }) => entry.id)).toEqual(["capture_one", "capture_two"]);
    expect(payload.entries[1]).toMatchObject({
      protocol: "openai-chat",
      modelId: "chat-128k",
      scenarioStep: 1,
      responseStatus: 429,
      messageCount: 1,
    });
    expect(payload.entries[0].rawBody).toBeUndefined();
    expect(payload.entries[0].headers).toBeUndefined();
  });

  it("bounds the listing at twenty without a limit, and honours a smaller one", async () => {
    seed(Array.from({ length: 30 }, (_value, index) => capture({ id: `capture_${index}` })));

    const all = await invoke(sessionsHandlers["sessions.harnessRequests.list"], { key: KEY });
    const three = await invoke(sessionsHandlers["sessions.harnessRequests.list"], { key: KEY, limit: 3 });

    expect(all.mock.calls[0][1].entries).toHaveLength(20);
    expect(three.mock.calls[0][1].entries.map((entry: { id: string }) => entry.id)).toEqual([
      "capture_27",
      "capture_28",
      "capture_29",
    ]);
  });

  it("refuses a limit outside the schema", async () => {
    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.list"], { key: KEY, limit: 500 });

    expect(respond.mock.calls[0][0]).toBe(false);
  });
});

describe("sessions.harnessRequests.read", () => {
  it("refuses when the harness is not enabled", async () => {
    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.read"], { key: KEY, id: "capture_one" });

    expect(respond.mock.calls[0][0]).toBe(false);
    expect(String(respond.mock.calls[0][2].message)).toContain("not enabled");
  });

  it("refuses an id it does not hold", async () => {
    seed([capture({ id: "capture_one" })]);

    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.read"], { key: KEY, id: "capture_nope" });

    expect(respond.mock.calls[0][0]).toBe(false);
    expect(String(respond.mock.calls[0][2].message)).toContain("no such harness request");
  });

  it("reads one request back projected, with the tools named and the params kept", async () => {
    seed([
      capture({
        id: "capture_one",
        body: {
          model: "chat-128k",
          temperature: 0,
          max_tokens: 1024,
          messages: [
            { role: "system", content: "you are a fixture" },
            { role: "user", content: "the team-chat delivery" },
          ],
          tools: [
            { type: "function", function: { name: "exec" } },
            { type: "function", function: { name: "read" } },
          ],
        },
      }),
    ]);

    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.read"], { key: KEY, id: "capture_one" });
    const request = respond.mock.calls[0][1].request;

    expect(request.messages).toHaveLength(2);
    expect(request.messages[1]).toMatchObject({ index: 1, role: "user", text: "the team-chat delivery" });
    expect(request.toolNames).toEqual(["exec", "read"]);
    expect(request.params).toMatchObject({ model: "chat-128k", temperature: 0, max_tokens: 1024 });
    expect(request.params.messages).toBeUndefined();
    expect(request.params.tools).toBeUndefined();
  });

  it("never returns the Authorization header", async () => {
    seed([capture({ id: "capture_one" })]);

    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.read"], { key: KEY, id: "capture_one" });
    const request = respond.mock.calls[0][1].request;

    // The control: the harness correlation header IS returned, so an empty
    // header map would not be what proves the redaction ran.
    expect(request.headers["x-player-one-harness-session"]).toBe(KEY);
    expect(request.headers.authorization).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain("player-one-test-harness-local");
  });

  it("reads Responses input_text blocks as text rather than as nameless parts", async () => {
    seed([
      capture({
        id: "capture_responses",
        protocol: "openai-responses",
        path: "/v1/responses",
        body: {
          model: "responses-128k",
          input: [{ role: "user", content: [{ type: "input_text", text: "arrived after the pause" }] }],
        },
      }),
    ]);

    const respond = await invoke(sessionsHandlers["sessions.harnessRequests.read"], {
      key: KEY,
      id: "capture_responses",
    });
    const request = respond.mock.calls[0][1].request;

    expect(request.messages[0]).toMatchObject({ role: "user", text: "arrived after the pause" });
  });
});
