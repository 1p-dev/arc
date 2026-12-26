/**
 * What `chat.send` records as a run's outcome.
 *
 * A run that dies before it reaches a provider does NOT reject the dispatch
 * promise: the runner turns its terminal failure into a final assistant card
 * ("⚠️ Agent failed before reply: ...") and returns normally. Until 2026-09-06
 * the completion wrote `ok` regardless, so `agent.wait` -- which reads that
 * cached entry before it looks at anything else -- answered "ok" for turns that
 * never ran. A battery lane measured six credential refusals as six healthy
 * turns because of it.
 *
 * The lifecycle stream is the authority `agent.wait`'s other branch already
 * trusts. These cases pin that the completion reads the same one, in both
 * directions: a lifecycle error becomes a recorded failure, and a run with no
 * lifecycle error stays "ok" (the control -- a reader that reported failure
 * either way would pass the first case and mean nothing).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../protocol/client-info.js";
import type { DedupeEntry } from "../server-shared.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(),
  loadSessionEntry: vi.fn((rawKey: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/sessions.json",
    entry: { sessionId: "session-1" } as { sessionId: string } | undefined,
    canonicalKey: rawKey,
  })),
  migrateAndPruneGatewaySessionStoreKey: vi.fn(({ key }: { key: string }) => ({ primaryKey: key })),
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: state.dispatchInboundMessage,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: state.loadSessionEntry,
    migrateAndPruneGatewaySessionStoreKey: state.migrateAndPruneGatewaySessionStoreKey,
  };
});

const { chatHandlers } = await import("./chat.js");

const REASON = "All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) hit its limit";

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map<string, DedupeEntry>(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function invokeChatSend(params: {
  runId: string;
  context: GatewayRequestContext;
  respond?: ReturnType<typeof vi.fn>;
  scopes?: string[];
}) {
  return chatHandlers["chat.send"]({
    params: {
      sessionKey: "main",
      message: "Review this",
      idempotencyKey: params.runId,
    },
    respond: (params.respond ?? vi.fn()) as never,
    req: { type: "req", id: params.runId, method: "chat.send" },
    client: {
      connId: "connection-1",
      connect: {
        client: {
          id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          version: "test",
          platform: "test",
        },
        scopes: params.scopes ?? ["operator.write"],
      },
    } as never,
    isWebchatConnect: () => true,
    context: params.context,
  });
}

/**
 * Stand in for the runner: start the agent run (so the completion takes the
 * ordinary reply path rather than the intercepted-command one), emit whatever
 * lifecycle event the case is about, and RESOLVE -- which is what the real
 * runner does on a failed turn.
 */
function dispatchThatEmits(runId: string, event: Record<string, unknown> | null) {
  return async (opts: { replyOptions?: { onAgentRunStart?: (id: string) => void } }) => {
    opts.replyOptions?.onAgentRunStart?.(runId);
    if (event) {
      emitAgentEvent({ runId, stream: "lifecycle", data: event });
    }
    return { replies: [] };
  };
}

/** Let the dispatch promise's `.then()` chain run to completion. */
async function settle() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("chat.send terminal run status", () => {
  beforeEach(() => {
    state.dispatchInboundMessage.mockReset();
    state.loadSessionEntry.mockClear();
    state.migrateAndPruneGatewaySessionStoreKey.mockClear();
  });

  it("records a failure when the run ended in a lifecycle error", async () => {
    const runId = `chat-terminal-error-${Date.now()}`;
    const context = createContext();
    state.dispatchInboundMessage.mockImplementation(
      dispatchThatEmits(runId, {
        phase: "error",
        endedAt: Date.now(),
        error: 'No API key found for provider "player-one-dev-fake".',
      }),
    );

    await invokeChatSend({ runId, context });
    await settle();

    const entry = context.dedupe.get(`chat:${runId}`);
    expect(entry?.ok).toBe(false);
    expect((entry?.payload as { status?: string })?.status).toBe("error");
    expect((entry?.payload as { summary?: string })?.summary).toContain("player-one-dev-fake");
    expect(entry?.error?.message).toContain("player-one-dev-fake");
  });

  it("replays that failure to a duplicate send under the same idempotency key", async () => {
    const runId = `chat-terminal-error-replay-${Date.now()}`;
    const context = createContext();
    state.dispatchInboundMessage.mockImplementation(
      dispatchThatEmits(runId, { phase: "error", endedAt: Date.now(), error: "All models failed (1)." }),
    );

    await invokeChatSend({ runId, context, scopes: ["operator.admin", "operator.write"] });
    await vi.waitFor(() => {
      expect(context.dedupe.has(`chat:${runId}`)).toBe(true);
    });

    const ownerRespond = vi.fn();
    await invokeChatSend({ runId, context, respond: ownerRespond, scopes: ["operator.admin", "operator.write"] });
    expect(ownerRespond).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ status: "error" }),
      expect.objectContaining({ message: "All models failed (1)." }),
      expect.objectContaining({ cached: true }),
    );

    const nonOwnerRespond = vi.fn();
    await invokeChatSend({ runId, context, respond: nonOwnerRespond, scopes: ["operator.write"] });
    expect(nonOwnerRespond).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ status: "error", summary: CONTACT_FAILURE_TEXT }),
      expect.objectContaining({ message: CONTACT_FAILURE_TEXT }),
      expect.objectContaining({ cached: true }),
    );
  });

  it.each(["ends in a lifecycle error", "rejects"])(
    "keeps the full reason of a run a non-owner started that %s, for the owner who asks later",
    async (how) => {
      const runId = `chat-owner-asks-later-${how.length}-${Date.now()}`;
      const context = createContext();
      const failure = createModelFallbackFailureError({ message: REASON, attempts: [] });
      state.dispatchInboundMessage.mockImplementation(
        how === "rejects"
          ? async () => {
              throw failure;
            }
          : dispatchThatEmits(runId, { phase: "error", error: REASON, modelFailure: { reason: "rate_limit" } }),
      );
      await invokeChatSend({ runId, context, scopes: ["operator.write"] });
      await vi.waitFor(() => {
        expect(context.dedupe.get(`chat:${runId}`)?.ok).toBe(false);
      });

      const ask = async (scopes: string[]) => {
        const respond = vi.fn();
        await invokeChatSend({ runId, context, respond, scopes });
        return JSON.stringify(respond.mock.calls);
      };
      expect(await ask(["operator.admin", "operator.write"])).toContain("Work (openai-codex:work)");
      const others = await ask(["operator.write"]);
      expect(others).toContain(CONTACT_FAILURE_TEXT);
      expect(others).not.toContain("openai-codex:work");
    },
  );

  it("records ok when the run ended normally", async () => {
    const runId = `chat-terminal-end-${Date.now()}`;
    const context = createContext();
    state.dispatchInboundMessage.mockImplementation(dispatchThatEmits(runId, { phase: "end", endedAt: Date.now() }));

    await invokeChatSend({ runId, context });
    await settle();

    const entry = context.dedupe.get(`chat:${runId}`);
    expect(entry?.ok).toBe(true);
    expect((entry?.payload as { status?: string })?.status).toBe("ok");
  });

  it("records ok when the run emitted no terminal lifecycle event at all", async () => {
    const runId = `chat-terminal-silent-${Date.now()}`;
    const context = createContext();
    state.dispatchInboundMessage.mockImplementation(dispatchThatEmits(runId, null));

    await invokeChatSend({ runId, context });
    await settle();

    const entry = context.dedupe.get(`chat:${runId}`);
    expect(entry?.ok).toBe(true);
    expect((entry?.payload as { status?: string })?.status).toBe("ok");
  });

  it("does not attribute another run's failure to this one", async () => {
    const other = `chat-terminal-other-${Date.now()}`;
    const runId = `chat-terminal-mine-${Date.now()}`;
    emitAgentEvent({
      runId: other,
      stream: "lifecycle",
      data: { phase: "error", endedAt: Date.now(), error: "somebody else's failure" },
    });

    const context = createContext();
    state.dispatchInboundMessage.mockImplementation(dispatchThatEmits(runId, null));

    await invokeChatSend({ runId, context });
    await settle();

    const entry = context.dedupe.get(`chat:${runId}`);
    expect(entry?.ok).toBe(true);
    expect((entry?.payload as { status?: string })?.status).toBe("ok");
  });
});
