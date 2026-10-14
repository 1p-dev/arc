import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig, RuntimeEnv } from "../runtime-api.js";
import { isRevokedProxyError } from "./errors.js";
import type { MSTeamsActivityHandler, MSTeamsMessageHandlerDeps } from "./monitor-handler.js";
import type { MSTeamsTurnContext } from "./sdk-types.js";

// The Bot Framework holds the webhook request open until the message handler
// returns, and the server cuts a socket after 30 idle seconds
// (`webhook-timeouts.ts`), so a turn longer than that lost its request. The
// handler now acknowledges at once and runs the turn after, on a copy of the
// activity, replying proactively once the context is revoked.

const turn = vi.hoisted(() => ({
  seen: [] as MSTeamsTurnContext[],
  release: () => {},
}));

vi.mock("./monitor-handler/message-handler.js", () => ({
  createMSTeamsMessageHandler: () => async (context: MSTeamsTurnContext) => {
    turn.seen.push(context);
    // A long turn: it does not end until the test says so.
    await new Promise<void>((resolve) => {
      turn.release = resolve;
    });
  },
}));

import { registerMSTeamsHandlers } from "./monitor-handler.js";

function captureOnMessage() {
  let onMessage: ((context: unknown, next: () => Promise<void>) => Promise<void>) | undefined;
  const handler: MSTeamsActivityHandler = {
    onMessage: (fn) => ((onMessage = fn), handler),
    onMembersAdded: () => handler,
    onReactionsAdded: () => handler,
    onReactionsRemoved: () => handler,
  };
  registerMSTeamsHandlers(handler, {
    cfg: {} as PlayerOneConfig,
    runtime: { error: vi.fn() } as unknown as RuntimeEnv,
    log: { info: vi.fn(), debug: vi.fn(), error: vi.fn() },
  } as unknown as MSTeamsMessageHandlerDeps);
  return onMessage!;
}

describe("msteams webhook acknowledgement", () => {
  it("answers the request before the turn ends, and the turn outlives the revoked context", async () => {
    const onMessage = captureOnMessage();
    const sendActivity = vi.fn(async () => ({ id: "sent" }));
    const { proxy, revoke } = Proxy.revocable(
      { activity: { id: "act-1", type: "message", text: "long job" }, sendActivity, sendActivities: vi.fn() },
      {},
    );
    const next = vi.fn(async () => undefined);

    // Property first: the handler returned (the request is answered) while the turn still runs.
    await onMessage(proxy, next);
    expect(next).toHaveBeenCalledOnce();
    expect(turn.seen).toHaveLength(1);

    // The SDK revokes the context when the handler returns.
    revoke();
    const kept = turn.seen[0];
    expect(kept.activity.text).toBe("long job");
    const sending = kept.sendActivity("reply");
    await expect(sending).rejects.toSatisfy(isRevokedProxyError);
    turn.release();
  });

  it("sends through the live context while it lasts", async () => {
    turn.seen.length = 0;
    const onMessage = captureOnMessage();
    const sendActivity = vi.fn(async () => ({ id: "sent" }));
    await onMessage(
      { activity: { id: "act-2", type: "message" }, sendActivity, sendActivities: vi.fn() },
      async () => {},
    );

    await turn.seen[0].sendActivity("typing");
    expect(sendActivity).toHaveBeenCalledWith("typing");
    turn.release();
  });
});
