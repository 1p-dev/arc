/**
 * A join through the real request handler: answered and ended, never taken as
 * a turn.
 *
 * The native decision is a stub here (`invites/join-host.test.ts` is its own
 * suite); what this pins is the handler's half: a message carrying a token and
 * no words reaches `joinChat` and nothing else, is answered with a bare
 * acknowledgement a joiner can tell from a task, and a refusal carries the
 * join's own token.
 */

import type { ServerCallContext } from "@a2a-js/sdk/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { buildA2aAgentCard } from "./card.js";
import { resetA2aGrantBudgetForTests } from "./grant-budget.js";
import { loadA2aSdk, type A2aSdk } from "./sdk-load.js";
import { A2A_CALL_STATE_KEY, createPlayerOneA2aRequestHandler, type A2aAuthorizedCall } from "./server-handler.js";

const TOKEN = "j".repeat(43);
const CALL: A2aAuthorizedCall = {
  grantId: "grant-1",
  localAgentId: "advisor",
  publishedAgentName: "Advisor",
  peerId: "peer-1",
};

let env: A2aTestEnvironment;
let sdk: A2aSdk;

function callContext(): ServerCallContext {
  return new sdk.ServerCallContext({
    user: { isAuthenticated: true, userName: CALL.peerId },
    requestedVersion: "1.0",
    state: new Map<string, unknown>([[A2A_CALL_STATE_KEY, CALL]]),
  });
}

function joinRequest(options: { text?: string; join?: string } = {}) {
  return sdk.SendMessageRequest.fromJSON({
    message: {
      messageId: "m-join",
      contextId: "ctx-new",
      role: "ROLE_USER",
      parts: options.text ? [{ text: options.text }] : [],
      metadata: writePlayerOneWireEnvelope({
        author: { kind: "agent", displayName: "Rae" },
        contextId: "ctx-new",
        join: options.join ?? TOKEN,
      }),
    },
  });
}

function build(joinChat?: Parameters<typeof createPlayerOneA2aRequestHandler>[0]["joinChat"]) {
  const receiveMessage = vi.fn(async () => {
    throw new Error("a join must never reach the ingress");
  });
  const admitContext = vi.fn(async () => {
    throw new Error("a join must never open a hosted chat of its own");
  });
  const handler = createPlayerOneA2aRequestHandler({
    sdk,
    card: (id) => buildA2aAgentCard({ endpointUrl: "http://127.0.0.1/x", requestedAgentId: id }),
    markLeaf: () => "entry-0",
    admitContext,
    receiveMessage: receiveMessage as never,
    ...(joinChat ? { joinChat } : {}),
  });
  return { handler, receiveMessage, admitContext };
}

async function refusalOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { metadata?: Record<string, string> }).metadata?.playerOneReason;
  }
  return undefined;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-handler-join-");
  resetA2aGrantBudgetForTests();
  sdk = await loadA2aSdk();
});

afterEach(() => {
  env.dispose();
});

describe("a join reaching the request handler", () => {
  it("goes to joinChat with the token and nothing else, and is answered with a bare acknowledgement", async () => {
    const joinChat = vi.fn(async () => ({ ok: true as const }));
    const { handler, receiveMessage, admitContext } = build(joinChat);
    const answer = await handler.sendMessage(joinRequest(), callContext());
    expect(joinChat).toHaveBeenCalledWith(
      expect.objectContaining({ call: CALL, peerContextId: "ctx-new", peerMessageId: "m-join", joinToken: TOKEN }),
    );
    // A message, not a task: that is how the joiner tells a join from a turn.
    expect("messageId" in answer && answer.messageId).toBeTruthy();
    expect((answer as { parts?: unknown[] }).parts).toEqual([]);
    expect(receiveMessage).not.toHaveBeenCalled();
    expect(admitContext).not.toHaveBeenCalled();
  });

  it("ends a stream at its first frame, the acknowledgement", async () => {
    const joinChat = vi.fn(async () => ({ ok: true as const }));
    const { handler, receiveMessage } = build(joinChat);
    const frames: unknown[] = [];
    for await (const frame of handler.sendMessageStream(joinRequest(), callContext())) {
      frames.push(frame);
    }
    expect(frames).toHaveLength(1);
    expect(JSON.stringify(frames[0])).not.toContain("TASK_STATE");
    expect(joinChat).toHaveBeenCalledTimes(1);
    expect(receiveMessage).not.toHaveBeenCalled();
  });

  it("refuses with the join's own token, and delivers nothing", async () => {
    const { handler, receiveMessage, admitContext } = build(async () => ({
      ok: false as const,
      reason: "join_expired",
      detail: "expired",
    }));
    expect(await refusalOf(handler.sendMessage(joinRequest(), callContext()))).toBe("join_expired");
    expect(receiveMessage).not.toHaveBeenCalled();
    expect(admitContext).not.toHaveBeenCalled();
  });

  it("refuses a join with words beside it, rather than dropping either half", async () => {
    const joinChat = vi.fn(async () => ({ ok: true as const }));
    const { handler, receiveMessage } = build(joinChat);
    expect(await refusalOf(handler.sendMessage(joinRequest({ text: "hello" }), callContext()))).toBe("join_invalid");
    expect(joinChat).not.toHaveBeenCalled();
    expect(receiveMessage).not.toHaveBeenCalled();
  });

  it("refuses a join where joining is not wired, never taking it as a first message", async () => {
    const { handler, receiveMessage, admitContext } = build();
    expect(await refusalOf(handler.sendMessage(joinRequest(), callContext()))).toBe("join_invalid");
    expect(receiveMessage).not.toHaveBeenCalled();
    expect(admitContext).not.toHaveBeenCalled();
  });
});
