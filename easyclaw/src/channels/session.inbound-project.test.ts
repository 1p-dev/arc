import { describe, expect, it, vi, beforeEach } from "vitest";

const setSessionProjectId = vi.fn<(sessionKey: string, projectId: string) => void>();
const hasSessionProjectAssignment = vi.fn<(sessionKey: string) => boolean>(() => false);
const getRuntimeConfigSnapshot = vi.fn<() => unknown>();

vi.mock("../projects/store.js", () => ({
  setSessionProjectId: (sessionKey: string, projectId: string) =>
    setSessionProjectId(sessionKey, projectId),
  hasSessionProjectAssignment: (sessionKey: string) => hasSessionProjectAssignment(sessionKey),
}));
vi.mock("../config/io.js", () => ({
  getRuntimeConfigSnapshot: () => getRuntimeConfigSnapshot(),
}));
// Partial: config/sessions.js is a barrel over a dozen submodules, and the
// unit-fast lane runs --isolate=false, so a factory listing only these two
// drops the rest for whichever sibling shares the fork. Caught by
// test/wholesale-module-mocks.test.ts, which bans NEW closed factories here.
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  recordSessionMetaFromInbound: async () => {},
  updateLastRoute: async () => {},
}));

const { recordInboundSession } = await import("./session.js");

const TESTING = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const cfg = {
  bindings: [
    {
      type: "route",
      agentId: "frank-mai-telegram-test",
      projectId: TESTING,
      match: { channel: "telegram", accountId: "frank-mai-telegram-test" },
    },
  ],
};

/**
 * #435's whole promise: a chat started by a channel message is filed under the
 * Project its binding names. The first implementation put the stamp on the
 * gateway RPC, behind `inputProvenance.kind === "external_user"` -- and every
 * producer of that provenance is webchat or a node event, so no Telegram,
 * WhatsApp or Slack message ever reached it. The resolver was unit-tested and
 * correct; nothing tested that anything CALLED it on the channel path, and the
 * gap only surfaced when the operator sent a real DM and the session filed to
 * Default.
 *
 * So these tests drive `recordInboundSession`, the seam every channel extension
 * actually calls.
 */
describe("an inbound channel message is filed under its binding's Project", () => {
  beforeEach(() => {
    setSessionProjectId.mockClear();
    hasSessionProjectAssignment.mockReturnValue(false);
    getRuntimeConfigSnapshot.mockReturnValue(cfg);
  });

  const record = (sessionKey: string, ctx: Record<string, unknown>) =>
    recordInboundSession({
      storePath: "/tmp/store.json",
      sessionKey,
      ctx: ctx as never,
      onRecordError: () => {},
    });

  it("stamps the Project the route names", async () => {
    await record("agent:frank-mai-telegram-test:telegram:frank-mai-telegram-test:direct:555000126", {
      OriginatingChannel: "telegram",
      AccountId: "frank-mai-telegram-test",
    });
    expect(setSessionProjectId).toHaveBeenCalledWith(
      "agent:frank-mai-telegram-test:telegram:frank-mai-telegram-test:direct:555000126",
      TESTING,
    );
  });

  it("leaves a chat that already has a Project alone", async () => {
    // An operator or agent may have moved it since; that decision wins.
    hasSessionProjectAssignment.mockReturnValue(true);
    await record("agent:frank-mai-telegram-test:telegram:frank-mai-telegram-test:direct:1", {
      OriginatingChannel: "telegram",
      AccountId: "frank-mai-telegram-test",
    });
    expect(setSessionProjectId).not.toHaveBeenCalled();
  });

  it("writes nothing when no binding names a Project", async () => {
    // "Unstamped" and "deliberately in Default" must stay distinguishable.
    await record("agent:other:telegram:other:direct:9", {
      OriginatingChannel: "telegram",
      AccountId: "other",
    });
    expect(setSessionProjectId).not.toHaveBeenCalled();
  });

  it("does not break message handling when the Project store throws", async () => {
    setSessionProjectId.mockImplementationOnce(() => {
      throw new Error("db locked");
    });
    await expect(
      record("agent:frank-mai-telegram-test:telegram:frank-mai-telegram-test:direct:2", {
        OriginatingChannel: "telegram",
        AccountId: "frank-mai-telegram-test",
      }),
    ).resolves.toBeUndefined();
  });
});
