import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerGetReplyCommonMocks } from "./get-reply.test-mocks.js";

const mocks = vi.hoisted(() => ({ steps: [] as string[], initSessionState: vi.fn() }));

registerGetReplyCommonMocks();

vi.mock("../../globals.js", () => ({ logVerbose: vi.fn() }));
vi.mock("./channel-auto.js", () => ({ askAutoForChannelTurn: async () => {} }));
vi.mock("./get-reply-directives.js", () => ({
  resolveReplyDirectives: async () => {
    mocks.steps.push("directives");
    return { kind: "reply", reply: { text: "ok" } };
  },
}));
vi.mock("./session.js", () => ({
  initSessionState: mocks.initSessionState,
  resolveSessionStateKey: () => "agent:main:main",
}));

const { getReplyFromConfig } = await import("./get-reply.js");

const MESSAGE = {
  Provider: "webchat",
  Surface: "webchat",
  ChatType: "direct",
  Body: "hello",
  BodyForAgent: "hello",
  RawBody: "hello",
  CommandBody: "hello",
  SessionKey: "agent:main:main",
};

describe("onSessionRowSaved", () => {
  beforeEach(() => {
    delete process.env.PLAYER_ONE_TEST_FAST;
    mocks.steps = [];
    mocks.initSessionState.mockReset();
  });

  it("fires once the session is resolved and saved, before the message's own work", async () => {
    mocks.initSessionState.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      mocks.steps.push("saved");
      return {
        sessionCtx: {},
        sessionEntry: {},
        previousSessionEntry: {},
        sessionStore: {},
        sessionKey: "agent:main:main",
        sessionId: "session-1",
        isNewSession: true,
        systemSent: false,
        abortedLastRun: false,
        storePath: "/tmp/sessions.json",
        sessionScope: "per-chat",
        groupResolution: undefined,
        isGroup: false,
        triggerBodyNormalized: "hello",
      };
    });
    await getReplyFromConfig(
      MESSAGE,
      {
        onSessionRowSaved: () => {
          mocks.steps.push("told");
        },
      },
      {},
    );
    expect(mocks.steps).toEqual(["saved", "told", "directives"]);
  });

  it("does not fire when the session could not be saved", async () => {
    mocks.initSessionState.mockRejectedValue(new Error("store closed"));
    const told = vi.fn();
    await expect(getReplyFromConfig(MESSAGE, { onSessionRowSaved: told }, {})).rejects.toThrow("store closed");
    expect(told).not.toHaveBeenCalled();
  });
});
