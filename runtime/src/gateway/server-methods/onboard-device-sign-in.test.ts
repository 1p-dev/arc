import { beforeEach, describe, expect, it, vi } from "vitest";
import { copilotDeviceSignIn } from "../../../extensions/github-copilot/device-sign-in.js";
import type { GatewayClient } from "./types.js";

/**
 * The gateway's half of generic OAuth device-code sign-in (exercised with GitHub Copilot's hook).
 * Pinned: the start answers the code, verification page and session id in the shape every sign-in's
 * start has (`flowType: "device"`), and never the device code; a reconnect names a row of that
 * provider or nothing; only the runtime's own connection may name the agent chat a sign-in is for,
 * every other connection is the operator's own; a sign-in an agent started puts its code on a card
 * in that chat, in the entry's data and never its text, and the card is told how it ended; the
 * status read answers only a sign-in the reader may read, by its id.
 */

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  status: vi.fn(),
  append: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
  onEnd: undefined as undefined | ((view: Record<string, unknown>, starter: string) => void),
}));

vi.mock("../../agents/auth-profiles/device-sign-in.js", () => ({
  OPERATOR_SIGN_IN_STARTER: "operator",
  startDeviceSignIn: mocks.start,
  deviceSignInStatus: mocks.status,
  liveDeviceSignInDeps: (
    _hook: unknown,
    _complete: unknown,
    onEnd?: (view: Record<string, unknown>, starter: string) => void,
  ) => {
    mocks.onEnd = onEnd;
    return {};
  },
}));
vi.mock("../../agents/auth-profiles/device-sign-in-store.js", () => ({ completeDeviceSignIn: vi.fn() }));
vi.mock("../../agents/auth-profiles/oauth-connect-trail.js", () => ({ recordOAuthConnectStart: vi.fn() }));
vi.mock("../system-entry.js", () => ({ appendSystemEntryInSessionLane: mocks.append }));
// The own-account hook (Player One AI) is tested on the full route, in onboard.sign-in-routes.test.ts.
vi.mock("../player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: vi.fn(() => false),
  ownChatAccountsOfProvider: vi.fn(() => []),
}));

const { deviceSignInStarter, readProviderDeviceSignIn, startProviderDeviceSignIn, PROVIDER_SIGN_IN_ENTRY_TYPE } =
  await import("./onboard-device-sign-in.js");

const VIEW = {
  sessionId: "boot.1.uuid",
  status: "pending",
  userCode: "WDJB-MJHT",
  verificationUri: "https://github.com/login/device",
  expiresAt: 1_800_000_000_000,
};

const RUNTIME = { connect: {}, internal: { allowCronCreatedBy: true } } as unknown as GatewayClient;
const BROWSER = { connect: {} } as unknown as GatewayClient;

function start(profileId: unknown, starter = "operator") {
  return startProviderDeviceSignIn({
    provider: "github-copilot",
    deviceSignIn: copilotDeviceSignIn,
    profileId,
    starter,
    respond: vi.fn(),
    log: undefined as never,
    onAccountChanged: () => {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.onEnd = undefined;
});

describe("who a sign-in belongs to", () => {
  it("is the chat the runtime's own connection names, and the operator for every other connection", () => {
    expect(deviceSignInStarter(RUNTIME, { agentSessionKey: "agent:main:chat-1" })).toBe("agent:agent:main:chat-1");
    expect(deviceSignInStarter(RUNTIME, {})).toBe("runtime");
    // A browser cannot pass itself off as an agent's chat, nor one chat as another.
    expect(deviceSignInStarter(BROWSER, { agentSessionKey: "agent:main:chat-1" })).toBe("operator");
    expect(deviceSignInStarter(null, { agentSessionKey: "agent:main:chat-1" })).toBe("operator");
    const app = { connect: {}, internal: { app: { source: "store", name: "notes", credential: "c" } } };
    expect(deviceSignInStarter(app as unknown as GatewayClient, { agentSessionKey: "x" })).toBe("app:store:notes");
  });
});

describe("onboard.oauth.start for a device sign-in provider", () => {
  it("answers the code and verification page as a device sign-in", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    const respond = vi.fn();
    await startProviderDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      profileId: undefined,
      starter: "operator",
      respond,
      log: undefined as never,
      onAccountChanged: () => {},
    });
    expect(respond).toHaveBeenCalledWith(true, {
      authUrl: "https://github.com/login/device",
      sessionId: "boot.1.uuid",
      flowType: "device",
      userCode: "WDJB-MJHT",
      expiresAt: 1_800_000_000_000,
    });
    // The operator's own start has no chat to put a card in.
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("signs back in only a row of the same provider", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    for (const [profileId, origin] of [
      ["github-copilot:work", "github-copilot:work"],
      [" github-copilot:work ", "github-copilot:work"],
      ["anthropic:default", undefined],
      ["github-copilotx:work", undefined],
      [42, undefined],
    ] as const) {
      mocks.start.mockClear();
      await start(profileId);
      expect((mocks.start.mock.calls[0]?.[0] as { originProfileId?: string } | undefined)?.originProfileId).toBe(
        origin,
      );
    }
  });

  it("puts an agent's sign-in on a card in its chat: the code in the card's data, never in the text", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    await start(undefined, "agent:agent:main:chat-1");
    expect(mocks.start.mock.calls[0]?.[0]).toMatchObject({ starter: "agent:agent:main:chat-1" });
    const card = mocks.append.mock.calls[0]?.[0] as { sessionKey: string; type: string; text: string; data: unknown };
    expect(card).toMatchObject({
      sessionKey: "agent:main:chat-1",
      type: PROVIDER_SIGN_IN_ENTRY_TYPE,
      data: {
        signInId: "boot.1.uuid",
        provider: "github-copilot",
        status: "pending",
        userCode: "WDJB-MJHT",
        verificationUri: "https://github.com/login/device",
      },
    });
    expect(card.text).not.toContain("WDJB-MJHT");
    expect(card.text).not.toContain("github.com");

    // How it ended reaches the same card, with the GitHub login and no code.
    mocks.onEnd?.({ ...VIEW, status: "done", login: "octocat", profileId: "github-copilot:octocat" }, "agent:x");
    const end = mocks.append.mock.calls[1]?.[0] as { sessionKey: string; text: string; data: Record<string, unknown> };
    expect(end.sessionKey).toBe("agent:main:chat-1");
    expect(end.data).toMatchObject({ signInId: "boot.1.uuid", status: "done", login: "octocat" });
    expect(end.data).not.toHaveProperty("userCode");
    expect(end.text).toContain("octocat");
  });

  it("answers a start the runtime refused as a failed start, in its words", async () => {
    mocks.start.mockResolvedValue({ ok: false, error: "Sign-ins with GitHub are already waiting." });
    const respond = vi.fn();
    await startProviderDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      profileId: undefined,
      starter: "operator",
      respond,
      log: undefined as never,
      onAccountChanged: () => {},
    });
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_oauth_failed",
      message: "Sign-ins with GitHub are already waiting.",
      details: { reason: "start_failed" },
    });
  });
});

describe("onboard.oauth.status", () => {
  it("answers a sign-in the reader may read, by its id", () => {
    mocks.status.mockReturnValue(VIEW);
    const respond = vi.fn();
    readProviderDeviceSignIn({ sessionId: " boot.1.uuid " }, "agent:agent:main:chat-1", respond);
    expect(mocks.status).toHaveBeenCalledWith("boot.1.uuid", "agent:agent:main:chat-1");
    expect(respond).toHaveBeenCalledWith(true, VIEW);
  });

  it("refuses an id it does not hold for the reader, a missing one and one that is not text", () => {
    mocks.status.mockReturnValue(undefined);
    for (const params of [{ sessionId: "someone-elses" }, {}, { sessionId: 7 }, undefined, { sessionId: "" }]) {
      const respond = vi.fn();
      readProviderDeviceSignIn(params, "operator", respond);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ details: { reason: "session_expired" } }),
      );
    }
  });
});
