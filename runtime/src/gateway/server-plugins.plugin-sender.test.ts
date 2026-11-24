/**
 * A send or post a loaded plugin makes carries no inside origin, whichever session it names as its sender
 * (T-inside-rule, PR #208, items 8 and 10). The plugin's scope (`plugins/registry.ts`) tells the runtime's side it is a
 * plugin; the sender's origin is then the plugin's (`api`) or the named session's own when that is more outside. The
 * runtime's own callers keep the named session's recorded origin, and an unstamped helper's is none.
 *
 * The session store is stated; the sender rule is the real `resolveSenderTurnOrigin`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";

const rows = vi.hoisted(() => new Map<string, MessageOrigin>());

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.get(sessionKey) : undefined),
  readSessionNoticeOrigin: (sessionKey: string | undefined) => (sessionKey ? rows.get(sessionKey) : undefined),
  readSessionScheduledJobs: () => ({}),
}));

const { __testing } = await import("./server-plugins.js");
const { withPluginRuntimePluginIdScope } = await import("../plugins/runtime/gateway-request-scope.js");
const { resolveSenderTurnOrigin } = await import("../agents/team-chat/sender-turn-origin.js");
const { turnIsInside } = await import("../sessions/message-origin.js");

const FRANK = "agent:main:main";
const UNSTAMPED_HELPER = "agent:main:subagent:helper";
const CONTACT_HELPER = "agent:main:subagent:contact-helper";

/** The sender's turn the team-chat runtime reads for a send naming `fromSessionKey`, as `send` and `post` build it. */
function senderTurn(fromSessionKey: string) {
  const pluginSender = __testing.loadedPluginSenderTurn(fromSessionKey);
  return resolveSenderTurnOrigin({
    agentSessionKey: fromSessionKey,
    ...(pluginSender ? { operatorDeviceTurn: pluginSender } : {}),
  });
}

afterEach(() => {
  rows.clear();
});

describe("a loaded plugin's send or post names a sender", () => {
  it("naming the operator's own chat, it carries the plugin's origin, never the operator's", () => {
    rows.set(FRANK, "operator");
    const turn = withPluginRuntimePluginIdScope("some-plugin", () => senderTurn(FRANK));
    expect(turn.origin).toBe("api");
    expect(turnIsInside(turn)).toBe(false);
  });

  it("naming an unstamped helper, it carries no inside origin (item 8)", () => {
    const turn = withPluginRuntimePluginIdScope("some-plugin", () => senderTurn(UNSTAMPED_HELPER));
    expect(turnIsInside(turn)).toBe(false);
  });

  it("naming a session a contact started, it keeps the contact's: the more outside", () => {
    rows.set(CONTACT_HELPER, "contact");
    const turn = withPluginRuntimePluginIdScope("some-plugin", () => senderTurn(CONTACT_HELPER));
    expect(turn.origin).toBe("contact");
  });
});

describe("the runtime's own send names a sender", () => {
  it("an unstamped helper's has no origin, so it is outside (item 8)", () => {
    const turn = senderTurn(UNSTAMPED_HELPER);
    expect(turn.origin).toBeUndefined();
    expect(turnIsInside(turn)).toBe(false);
  });

  it("control: a session recorded as the operator's keeps it, as before", () => {
    rows.set(FRANK, "operator");
    expect(__testing.loadedPluginSenderTurn(FRANK)).toBeUndefined();
    expect(senderTurn(FRANK).origin).toBe("operator");
  });
});
