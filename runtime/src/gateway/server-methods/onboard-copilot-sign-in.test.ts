import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The gateway's half of "Sign in with GitHub" for GitHub Copilot. Pinned: the start answers the code, GitHub's page and
 * a session id in the shape every sign-in's start has (`flowType: "device"`), and never the device code; a reconnect
 * names a Copilot row or nothing; the status read answers only a sign-in this gateway holds, by its id.
 */

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  status: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/copilot-device-sign-in.js", () => ({
  startCopilotSignIn: mocks.start,
  copilotSignInStatus: mocks.status,
  liveCopilotSignInDeps: () => ({}),
}));
vi.mock("../../agents/auth-profiles/copilot-device-sign-in-store.js", () => ({ completeCopilotSignIn: vi.fn() }));
vi.mock("../../agents/auth-profiles/oauth-connect-trail.js", () => ({ recordOAuthConnectStart: vi.fn() }));

const { readCopilotDeviceSignIn, startCopilotDeviceSignIn } = await import("./onboard-copilot-sign-in.js");

const VIEW = {
  sessionId: "boot.1.uuid",
  status: "pending",
  userCode: "WDJB-MJHT",
  verificationUri: "https://github.com/login/device",
  expiresAt: 1_800_000_000_000,
};

beforeEach(() => vi.clearAllMocks());

describe("onboard.oauth.start for github-copilot", () => {
  it("answers the code and GitHub's page as a device sign-in", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    const respond = vi.fn();
    await startCopilotDeviceSignIn({
      profileId: undefined,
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
  });

  it("signs back in only a Copilot row", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    for (const [profileId, origin] of [
      ["github-copilot:work", "github-copilot:work"],
      [" github-copilot:work ", "github-copilot:work"],
      ["anthropic:default", undefined],
      ["github-copilotx:work", undefined],
      [42, undefined],
    ] as const) {
      mocks.start.mockClear();
      await startCopilotDeviceSignIn({
        profileId,
        respond: vi.fn(),
        log: undefined as never,
        onAccountChanged: () => {},
      });
      expect((mocks.start.mock.calls[0]?.[0] as { originProfileId?: string } | undefined)?.originProfileId).toBe(
        origin,
      );
    }
  });

  it("answers a start the runtime refused as a failed start, in its words", async () => {
    mocks.start.mockResolvedValue({ ok: false, error: "Sign-ins with GitHub are already waiting." });
    const respond = vi.fn();
    await startCopilotDeviceSignIn({
      profileId: undefined,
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
  it("answers a sign-in this gateway holds, by its id", () => {
    mocks.status.mockReturnValue(VIEW);
    const respond = vi.fn();
    readCopilotDeviceSignIn({ sessionId: " boot.1.uuid " }, respond);
    expect(mocks.status).toHaveBeenCalledWith("boot.1.uuid");
    expect(respond).toHaveBeenCalledWith(true, VIEW);
  });

  it("refuses an id it does not hold, a missing one and one that is not text", () => {
    mocks.status.mockReturnValue(undefined);
    for (const params of [{ sessionId: "someone-elses" }, {}, { sessionId: 7 }, undefined, { sessionId: "" }]) {
      const respond = vi.fn();
      readCopilotDeviceSignIn(params, respond);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ details: { reason: "session_expired" } }),
      );
    }
  });
});
