import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLaneClearedError } from "../../process/command-queue.js";

const state = vi.hoisted(() => ({
  failure: undefined as unknown,
  result: undefined as unknown,
  sent: [] as string[],
  cards: [] as Array<{ sessionKey: string; failure?: unknown; cardOnly?: boolean }>,
}));

vi.mock("../../gateway/chat-request-failure.js", () => ({
  persistChatRequestFailureInSessionLane: async (params: (typeof state.cards)[number]) => {
    state.cards.push(params);
    return { ok: true };
  },
}));

vi.mock("../../agents/model-fallback.js", () => ({
  resolveSessionActiveModelCandidate: () => undefined,
  combineModelFallbackAbortSignals: (signal: AbortSignal | undefined) => signal,
  runWithModelFallback: async () => {
    if (state.failure) {
      throw state.failure;
    }
    return { result: state.result, provider: "player-one-dev-fake", model: "echo-32k", attempts: [] };
  },
}));

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: (channel: string | undefined) => channel === "telegram",
  routeReply: async (params: { payload: { text?: string } }) => {
    state.sent.push(params.payload.text ?? "");
    return { ok: true };
  },
}));

import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
} from "../../agents/model-fallback-failure.js";
import { CONTEXT_RECOVERY_PRESERVED_NOTICE } from "../../canon/displacement.js";
import { CONTACT_FAILURE_TEXT } from "./failure-reply.js";
import { createFollowupRunner } from "./followup-runner.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

const modelsFailed = () =>
  createModelFallbackFailureError({
    message: "all models failed",
    attempts: [
      { provider: "player-one-dev-fake", model: "echo-32k", error: "limit", reason: "rate_limit", dispatched: true },
    ],
    requestedRef: "player-one-dev-fake/echo-32k",
  });

const runQueued = async (channel: string, run: Parameters<typeof createMockFollowupRun>[0] = {}) => {
  const runner = createFollowupRunner({
    typing: createMockTypingController(),
    typingMode: "instant",
    defaultModel: "player-one-dev-fake/echo-32k",
  });
  await runner(
    createMockFollowupRun({
      originatingChannel: channel as never,
      originatingTo: "7",
      ...run,
      run: { provider: "player-one-dev-fake", model: "echo-32k", messageProvider: channel, ...run.run },
    }),
  );
};

describe("a queued message whose run fails", () => {
  beforeEach(() => {
    state.sent = [];
    state.cards = [];
    state.failure = modelsFailed();
  });

  it("tells an outside contact one sentence, once, and leaves the reason on the owner's card", async () => {
    await runQueued("telegram", { run: { sessionKey: "agent:main:telegram:direct:7" } });
    expect(state.sent).toEqual([CONTACT_FAILURE_TEXT]);
    expect(state.cards).toMatchObject([
      { sessionKey: "agent:main:telegram:direct:7", failure: state.failure, cardOnly: true },
    ]);
  });

  it.each([
    [true, CONTEXT_RECOVERY_PRESERVED_NOTICE],
    [undefined, CONTACT_FAILURE_TEXT],
  ] as const)("in a chat too long for its model, tells a contact who may run /compact: %s", async (may, told) => {
    state.failure = new Error("prompt is too long: 250000 tokens");
    await runQueued("telegram", { run: { sessionKey: "agent:main:telegram:direct:7", senderMayCommand: may } });
    expect(state.sent).toEqual([told]);
    expect(state.cards).toHaveLength(1);
  });

  it("tells the owner what failed", async () => {
    await runQueued("telegram", { run: { senderIsOwner: true, ownerAuthoritySource: "connection" } });
    expect(state.sent).toEqual([formatTerminalModelFailureForUser(modelsFailed())]);
    expect(state.cards).toEqual([]);
  });

  it("tells an outside contact the answer alone when a tool failed beside it, and the owner both", async () => {
    state.failure = undefined;
    state.result = { payloads: [{ text: "ok" }, { text: "⚠️ Message failed", isError: true }], meta: {} };
    await runQueued("telegram");
    expect(state.sent).toEqual(["ok"]);
    state.sent = [];
    await runQueued("telegram", { run: { senderIsOwner: true, ownerAuthoritySource: "connection" } });
    expect(state.sent).toEqual(["ok", "⚠️ Message failed"]);
  });

  it("replaces error payloads even when meta.error.message or the first error payload is empty", async () => {
    state.failure = undefined;
    state.result = {
      payloads: [
        { text: "", isError: true },
        { text: "anthropic/secret-account: 500", isError: true },
      ],
      meta: { stopReason: "error", error: { kind: "unknown", message: "" } },
    };
    await runQueued("telegram");
    expect(state.sent).toEqual([CONTACT_FAILURE_TEXT]);
    expect(state.cards).toHaveLength(1);
  });

  it("isn't answered twice in the web app, which shows the failure itself", async () => {
    await runQueued("webchat");
    expect(state.sent).toEqual([]);
  });

  it("isn't answered when it was cancelled", async () => {
    state.failure = new CommandLaneClearedError("main");
    await runQueued("telegram");
    expect(state.sent).toEqual([]);
  });
});
