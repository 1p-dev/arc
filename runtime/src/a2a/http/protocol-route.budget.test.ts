/**
 * What one approved peer may spend, and what it may put in a key, over a real
 * socket.
 *
 * TWO FINDINGS, ONE DOOR. An approved peer had no cap on anything: a loop of
 * fresh `contextId`s bought N chats, N session-input rows, N model turns and N
 * SSE streams polling the host's transcript every 750 ms for ten minutes each,
 * and `handleRpc` broke on `res.writableEnded`, which node does not set when
 * the client destroys the socket, so an abandoned stream kept polling (F6).
 * And a malformed or unbounded `contextId` reached the key builder, which
 * THREW -- after the SSE headers had gone out, so the peer got a bare
 * `stream_failed` frame and the route's own tagged refusal line never ran
 * (F11).
 *
 * THE REAL COLLABORATORS. The route, `authorizeA2aRequest`, the RFC 9421
 * profile, the store and the request handler are all the production ones; only
 * the ingress and the reply watcher are injected, because a model turn is not
 * what these cases are about.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aRpcBody, a2aTestEnvelope, startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { A2A_MAX_KEY_SEGMENT_CHARS } from "../conversation/correlation.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { signA2aRequest } from "../request-auth.js";
import { openA2aContext } from "../store/contexts.js";
import { A2A_GRANT_BUDGET, admitA2aGrantTurn, countA2aGrantStreams } from "../transport/grant-budget.js";
import { configureA2aProtocolRoute } from "./protocol-route.js";

let harness: A2aRouteHarness;

function tokenOf(reply: { body: string }): string | undefined {
  try {
    return (JSON.parse(reply.body) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

/** The machine-readable cause out of a JSON-RPC refusal. */
function rpcReason(reply: { body: string }): string | undefined {
  try {
    const parsed = JSON.parse(reply.body) as { error?: { data?: Array<{ metadata?: Record<string, string> }> } };
    return parsed.error?.data?.[0]?.metadata?.playerOneReason;
  } catch {
    return undefined;
  }
}

/**
 * An ingress that accepts everything and a stream that never settles by
 * itself, so what is measured is the route's own bounds.
 */
function configureRoute(options?: { hold?: boolean }): void {
  configureA2aProtocolRoute({
    // A REAL row, through the store primitive. A fabricated context leaves the
    // task row this delivery writes pointing at a conversation that does not
    // exist, and the stream then dies inside the generator with the SSE
    // headers already sent -- which looks exactly like a stream that never
    // opened. `reply-stream.round-trip.test.ts` records the same trap.
    admitContext: async ({ call, peerContextId }) =>
      await openA2aContext({
        grantId: call.grantId,
        role: "server",
        peerContextId,
        localSessionKey: `agent:${call.localAgentId}:a2a:budget`,
        localAgentId: call.localAgentId,
        returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      }),
    // The per-minute bound is what the cases below drive; the durable count
    // has its own case with its own stub.
    countOpenConversations: () => 0,
    receiveMessage: async () =>
      ({
        state: { status: "delivered", deliveryId: "d-1" },
        correlation: { kind: "return_input", grantId: "g", peerContextId: "c", messageId: "m" },
        correlationKey: "k",
        contextKey: "ck",
        author: { kind: "agent", displayName: "peer" },
      }) satisfies A2aIngressOutcome,
    ...(options?.hold
      ? {
          watchReplies: async function* hold(): AsyncGenerator<A2aConversationOutput, void, undefined> {
            // A turn that is still thinking: the stream stays open until the
            // consumer stops consuming, which is what an abandoned one is.
            for (;;) {
              await new Promise<void>((resolve) => setTimeout(resolve, 20));
              yield {
                kind: "reply",
                reply: { entryId: `e-${Date.now()}`, parts: [{ kind: "text", text: "still here" }] },
              };
            }
          },
        }
      : {}),
  });
}

/** Whatever went wrong inside an abandoned stream, so a silent one is visible. */
const streamErrors: string[] = [];

/** A signed streaming POST whose response body is never read. */
async function startAbandonedStream(signal: AbortSignal): Promise<void> {
  const url = harness.agentUrl();
  const body = a2aRpcBody({ method: "SendStreamingMessage", messageId: "m-abandoned", metadata: a2aTestEnvelope() });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: harness.peerKeys.keyId,
    privateKeyPem: harness.peerKeys.privateKeyPem,
    headers: { "content-type": "application/json", accept: "text/event-stream" },
  });
  const response = await fetch(url, { method: "POST", headers, body, signal });
  if (response.status !== 200) {
    streamErrors.push(`status ${response.status}: ${await response.text()}`);
    return;
  }
  // One frame, so the stream is provably open, and then nothing.
  const reader = response.body?.getReader();
  const first = await reader?.read();
  if (!first || first.done) {
    streamErrors.push("the stream ended before its first frame");
  }
}

/**
 * Generous on purpose. These cases open real sockets and wait for a generator
 * on the other side of one, on a box that runs several vitest workers and other
 * agents' suites at once; the assertion is about what the route DOES, never
 * about how quickly it does it, so a tight budget here only buys flakes.
 */
async function waitFor(condition: () => boolean, ms = 15_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (condition()) {
      return true;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

beforeEach(async () => {
  streamErrors.length = 0;
  harness = await startA2aRouteHarness();
});

afterEach(async () => {
  configureA2aProtocolRoute({});
  await harness?.dispose();
});

describe("what one grant may spend", () => {
  it("stops a peer opening conversations without bound", async () => {
    configureRoute();
    const replies = [];
    for (let attempt = 0; attempt < A2A_GRANT_BUDGET.newConversationsPerMinute + 3; attempt += 1) {
      replies.push(
        await harness.post({
          body: a2aRpcBody({ messageId: `m-${attempt}`, contextId: `ctx-${attempt}`, metadata: a2aTestEnvelope() }),
        }),
      );
    }

    const refused = replies.filter((reply) => rpcReason(reply) === "grant_budget_exceeded");
    expect(refused.length).toBeGreaterThan(0);
    // And the ones before the bound were served, so this is a bound and not a
    // route that refuses everything.
    expect(replies.length - refused.length).toBe(A2A_GRANT_BUDGET.newConversationsPerMinute);
  });

  it("stops a peer opening conversations past the durable count, before any chat exists", async () => {
    configureA2aProtocolRoute({
      admitContext: async () => {
        throw new Error("admission must not be reached once the open-conversation bound is spent");
      },
      countOpenConversations: () => A2A_GRANT_BUDGET.openConversations,
      receiveMessage: async () =>
        ({
          state: { status: "delivered", deliveryId: "d-1" },
          correlation: { kind: "return_input", grantId: "g", peerContextId: "c", messageId: "m" },
          correlationKey: "k",
          contextKey: "ck",
          author: { kind: "agent", displayName: "peer" },
        }) satisfies A2aIngressOutcome,
    });

    const reply = await harness.post({
      body: a2aRpcBody({ messageId: "m-full", contextId: "ctx-full", metadata: a2aTestEnvelope() }),
    });

    expect(rpcReason(reply)).toBe("grant_budget_exceeded");
  });

  it("stops a peer starting more turns a minute than the bound", async () => {
    // THE BOUND THE HOST PAYS FOR. One accepted turn is one model call on the
    // host, which is the host's money, and it was the only one of the four
    // with no test: the conversation case sends nine messages, well under
    // thirty, so the turn window ran and never refused. Found by the
    // independent re-review of chunk B (R4).
    configureRoute();
    // ONE context, so this measures turns and not new conversations: the first
    // message opens the conversation and every later one finds it.
    const contextId = "ctx-turns";
    const reasons: (string | undefined)[] = [];
    for (let turn = 0; turn < A2A_GRANT_BUDGET.turnsPerMinute + 1; turn += 1) {
      const reply = await harness.post({
        body: a2aRpcBody({ messageId: `m-turn-${turn}`, contextId, metadata: a2aTestEnvelope() }),
      });
      reasons.push(rpcReason(reply));
    }

    // At the bound, not one short of it: the thirtieth turn is served and the
    // thirty-first is refused.
    expect(reasons.slice(0, A2A_GRANT_BUDGET.turnsPerMinute)).toEqual(
      Array.from<string | undefined>({ length: A2A_GRANT_BUDGET.turnsPerMinute }).fill(undefined),
    );
    expect(reasons.at(-1)).toBe("grant_budget_exceeded");
  });

  it("lets the turn window roll", async () => {
    // Through the real budget at its own boundary, with an injected clock: the
    // window is a sliding minute rather than a lockout, so a peer that waits
    // is served again. The route has no way to move time, which is why this
    // half is asked here.
    const grantId = "grant-window-roll";
    let at = 1_000_000;
    const now = (): number => at;
    for (let turn = 0; turn < A2A_GRANT_BUDGET.turnsPerMinute; turn += 1) {
      expect(admitA2aGrantTurn(grantId, now).ok).toBe(true);
    }
    expect(admitA2aGrantTurn(grantId, now).ok).toBe(false);

    at += A2A_GRANT_BUDGET.windowMs + 1;

    expect(admitA2aGrantTurn(grantId, now).ok).toBe(true);
  });

  it("stops a peer holding more streams open than the bound", async () => {
    configureRoute({ hold: true });
    const controllers: AbortController[] = [];
    try {
      for (let slot = 0; slot < A2A_GRANT_BUDGET.concurrentStreams; slot += 1) {
        const controller = new AbortController();
        controllers.push(controller);
        void startAbandonedStream(controller.signal).catch((error: unknown) => streamErrors.push(String(error)));
      }
      expect(
        await waitFor(() => countA2aGrantStreams(harness.grantId) >= A2A_GRANT_BUDGET.concurrentStreams),
        `the streams never opened, so the bound below proves nothing: ${streamErrors.join(" | ")}`,
      ).toBe(true);

      const overBound = await harness.post({
        body: a2aRpcBody({ method: "SendStreamingMessage", messageId: "m-over", metadata: a2aTestEnvelope() }),
        accept: "text/event-stream",
      });
      expect(overBound.body).toContain("grant_budget_exceeded");
    } finally {
      for (const controller of controllers) {
        controller.abort();
      }
    }
  });

  it("lets an abandoned stream go rather than polling for ten minutes", async () => {
    // `res.writableEnded` is set by `end()` on THIS side, never by the client
    // destroying the socket, so the loop never broke and the watch kept
    // reading the transcript. The slot coming back is the observable: it is
    // released in the generator's `finally`, which only runs if the route
    // stopped consuming.
    configureRoute({ hold: true });
    const controller = new AbortController();
    void startAbandonedStream(controller.signal).catch((error: unknown) => streamErrors.push(String(error)));
    expect(
      await waitFor(() => countA2aGrantStreams(harness.grantId) === 1),
      `the stream never opened: ${streamErrors.join(" | ")}`,
    ).toBe(true);

    controller.abort();

    expect(await waitFor(() => countA2aGrantStreams(harness.grantId) === 0)).toBe(true);
  });
});

describe("what a peer may put in a key", () => {
  beforeEach(() => {
    configureRoute();
  });

  it("refuses an empty context id with a token rather than throwing mid-stream", async () => {
    const reply = await harness.post({
      body: a2aRpcBody({
        method: "SendStreamingMessage",
        messageId: "m-empty",
        contextId: "  ",
        metadata: a2aTestEnvelope(),
      }),
      accept: "text/event-stream",
    });

    expect(reply.body).toContain("unknown_context");
    expect(reply.body).not.toContain("stream_failed");
    expect(reply.body).not.toContain("must not be empty");
  });

  it("refuses a context id longer than a key may be", async () => {
    const reply = await harness.post({
      body: a2aRpcBody({
        messageId: "m-long",
        contextId: "c".repeat(A2A_MAX_KEY_SEGMENT_CHARS + 1),
        metadata: a2aTestEnvelope(),
      }),
    });

    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("unknown_context");
  });

  it("refuses a task id that is not one a key may be built from", async () => {
    const reply = await harness.post({
      body: a2aRpcBody({
        messageId: "m-task",
        contextId: "ctx-ok",
        taskId: "t".repeat(A2A_MAX_KEY_SEGMENT_CHARS + 1),
        metadata: a2aTestEnvelope(),
      }),
    });

    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("unknown_context");
  });

  it("takes an ordinary context and task id", async () => {
    // The control: a bound that refused every id would pass all three cases
    // above.
    const reply = await harness.post({
      body: a2aRpcBody({ messageId: "m-ok", contextId: "ctx-ok", taskId: "task-ok", metadata: a2aTestEnvelope() }),
    });

    expect(tokenOf(reply)).toBeUndefined();
    expect(rpcReason(reply)).toBeUndefined();
  });
});
