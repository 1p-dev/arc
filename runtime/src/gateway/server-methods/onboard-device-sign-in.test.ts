import { beforeEach, describe, expect, it, vi } from "vitest";
import { copilotDeviceSignIn } from "../../../extensions/github-copilot/device-sign-in.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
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
  completeDeviceSignIn: vi.fn(),
  providerRowsOf: vi.fn((): Array<{ id: string; enabled: boolean }> => []),
  askTurnOn: vi.fn(async () => ({ ok: true as const, approvalId: "card-1", note: "asked" })),
  readRunTurnOrigin: vi.fn((): TurnOrigin => ({ origin: "operator", passedOn: false })),
  readTurnOrigin: vi.fn((): TurnOrigin => ({ origin: "operator", passedOn: false })),
  resolvePrincipal: vi.fn(() => "local" as const),
  complete: undefined as undefined | ((finish: Record<string, unknown>) => Promise<Record<string, unknown>>),
  onEnd: undefined as undefined | ((view: Record<string, unknown>, starter: string) => void),
}));

vi.mock("../../agents/auth-profiles/device-sign-in.js", () => ({
  OPERATOR_SIGN_IN_STARTER: "operator",
  startDeviceSignIn: mocks.start,
  deviceSignInStatus: mocks.status,
  liveDeviceSignInDeps: (
    _hook: unknown,
    complete: (finish: Record<string, unknown>) => Promise<Record<string, unknown>>,
    onEnd?: (view: Record<string, unknown>, starter: string) => void,
  ) => {
    mocks.complete = complete;
    mocks.onEnd = onEnd;
    return {};
  },
}));
vi.mock("../../agents/auth-profiles/device-sign-in-store.js", () => ({
  completeDeviceSignIn: mocks.completeDeviceSignIn,
}));
vi.mock("../../agents/providers/provider-switch.js", () => ({
  providerRowsOf: mocks.providerRowsOf,
}));
vi.mock("../../agents/tools/provider-turn-on-card.js", () => ({
  askOperatorToTurnOnAfterConnect: mocks.askTurnOn,
}));
vi.mock("../../agents/turn-origin.js", () => ({
  readRunTurnOrigin: mocks.readRunTurnOrigin,
  readTurnOrigin: mocks.readTurnOrigin,
}));
vi.mock("../../agents/policy/local-resource-principal.js", () => ({
  resolveAgentLocalResourcePrincipal: mocks.resolvePrincipal,
}));
vi.mock("../../agents/auth-profiles/oauth-connect-trail.js", () => ({
  recordOAuthConnectStart: vi.fn(),
}));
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

function start(profileId: unknown, starter = "operator", extra?: { isOperator?: boolean; runId?: string }) {
  return startProviderDeviceSignIn({
    provider: "github-copilot",
    deviceSignIn: copilotDeviceSignIn,
    profileId,
    starter,
    ...(extra?.isOperator !== undefined ? { isOperator: extra.isOperator } : {}),
    ...(extra?.runId !== undefined ? { runId: extra.runId } : {}),
    respond: vi.fn(),
    log: undefined as never,
    onAccountChanged: () => {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.complete = undefined;
  mocks.onEnd = undefined;
  mocks.providerRowsOf.mockReturnValue([]);
  mocks.askTurnOn.mockResolvedValue({ ok: true, approvalId: "card-1", note: "asked" });
  mocks.readRunTurnOrigin.mockReturnValue({ origin: "operator", passedOn: false });
  mocks.readTurnOrigin.mockReturnValue({ origin: "operator", passedOn: false });
  mocks.resolvePrincipal.mockReturnValue("local");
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
      isOperator: true,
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
    const card = mocks.append.mock.calls[0]?.[0] as {
      sessionKey: string;
      type: string;
      text: string;
      data: unknown;
    };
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
    const end = mocks.append.mock.calls[1]?.[0] as {
      sessionKey: string;
      text: string;
      data: Record<string, unknown>;
    };
    expect(end.sessionKey).toBe("agent:main:chat-1");
    expect(end.data).toMatchObject({ signInId: "boot.1.uuid", status: "done", login: "octocat" });
    expect(end.data).not.toHaveProperty("userCode");
    expect(end.text).toContain("octocat");
  });

  it("settles chat beside the free trial for a sign-in an agent started, and not for the operator's own", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    mocks.completeDeviceSignIn.mockResolvedValue({ ok: false, code: "x", error: "x" });
    for (const [starter, settles] of [
      ["agent:agent:main:chat-1", true],
      ["runtime", true],
      ["app:store:notes", true],
      ["operator", false],
    ] as const) {
      await start(undefined, starter);
      await mocks.complete?.({ tokens: {} });
      expect(typeof mocks.completeDeviceSignIn.mock.calls.at(-1)?.[0].settleNewAccount, starter).toBe(
        settles ? "function" : "undefined",
      );
    }
  });

  it("keeps a switched-off provider or account off for an agent sign-in and raises a non-blocking turn-on card with captured origin", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    mocks.providerRowsOf.mockReturnValue([{ id: "github-copilot", enabled: false }]);
    mocks.readRunTurnOrigin.mockReturnValue({ origin: "operator", passedOn: false });
    mocks.completeDeviceSignIn.mockResolvedValue({
      ok: true,
      profileId: "github-copilot:octocat",
      outcome: "reconnected",
      created: false,
      expiresAt: 0,
      login: "octocat",
      accountStayedOff: true,
    });
    await start("github-copilot:octocat", "agent:agent:main:chat-1", { isOperator: false, runId: "run-start-1" });
    // Change the live reader before completion to confirm start-time origin was captured.
    mocks.readRunTurnOrigin.mockReturnValue({ origin: "hook", passedOn: true });
    mocks.readTurnOrigin.mockReturnValue({ origin: "hook", passedOn: true });

    const outcome = await mocks.complete?.({
      tokens: { access: "a", refresh: "r", expires: 1 }, // secret-scan-ok: synthetic fixture
      originProfileId: "github-copilot:octocat",
    });
    expect(mocks.completeDeviceSignIn).toHaveBeenCalledWith(expect.objectContaining({ preserveOperatorDisable: true }));
    expect(mocks.askTurnOn).toHaveBeenCalledWith(
      {
        providerId: "github-copilot",
        profileId: "github-copilot:octocat",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "sign_in",
      },
      {
        sessionKey: "agent:main:chat-1",
        agentId: "main",
        runId: "run-start-1",
        operatorDeviceTurn: {
          sessionKey: "agent:main:chat-1",
          agentId: "main",
          runId: "run-start-1",
          origin: { origin: "operator", passedOn: false },
        },
        sandboxed: false,
      },
    );
    expect(outcome).toMatchObject({
      ok: true,
      providerStayedOff: true,
      accountStayedOff: true,
      turnOnApprovalId: "card-1",
    });

    mocks.onEnd?.(
      {
        ...VIEW,
        status: "done",
        login: "octocat",
        profileId: "github-copilot:octocat",
        providerStayedOff: true,
        accountStayedOff: true,
        turnOnApprovalId: "card-1",
      },
      "agent:agent:main:chat-1",
    );
    const doneCard = mocks.append.mock.calls.at(-1)?.[0] as {
      text: string;
      data: Record<string, unknown>;
    };
    expect(doneCard.text).toContain("The GitHub Copilot sign-in was saved (octocat) as github-copilot:octocat.");
    expect(doneCard.text).not.toContain("connected");
    expect(doneCard.text).toContain("stayed off; an approval card in this chat asks whether to turn them back on.");
    expect(doneCard.data).toMatchObject({
      providerStayedOff: true,
      accountStayedOff: true,
      turnOnApprovalId: "card-1",
    });
  });

  it("respects explicit isOperator authority independently of starter string", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    mocks.completeDeviceSignIn.mockResolvedValue({
      ok: true,
      profileId: "github-copilot:octocat",
      outcome: "reconnected",
      created: false,
      expiresAt: 0,
      login: "octocat",
      accountStayedOff: true,
    });
    // Non-operator caller with default starter still preserves operator disable.
    await start("github-copilot:octocat", "operator", { isOperator: false });
    await mocks.complete?.({
      tokens: { access: "a", refresh: "r", expires: 1 }, // secret-scan-ok: synthetic fixture
      originProfileId: "github-copilot:octocat",
    });
    expect(mocks.completeDeviceSignIn).toHaveBeenCalledWith(expect.objectContaining({ preserveOperatorDisable: true }));

    // Operator-authorized app starter lifts operator disable without raising a chat card.
    mocks.completeDeviceSignIn.mockClear();
    mocks.completeDeviceSignIn.mockResolvedValue({
      ok: true,
      profileId: "github-copilot:octocat",
      outcome: "reconnected",
      created: false,
      expiresAt: 0,
      login: "octocat",
    });
    await start("github-copilot:octocat", "app:store:owner-app", { isOperator: true });
    await mocks.complete?.({
      tokens: { access: "a", refresh: "r", expires: 1 }, // secret-scan-ok: synthetic fixture
      originProfileId: "github-copilot:octocat",
    });
    expect(mocks.completeDeviceSignIn).toHaveBeenCalledWith(
      expect.not.objectContaining({ preserveOperatorDisable: true }),
    );
    expect(mocks.askTurnOn).not.toHaveBeenCalled();
  });

  it("does not preserve an account disable or raise a card for the operator's own sign-in", async () => {
    mocks.start.mockResolvedValue({ ok: true, signIn: VIEW });
    mocks.completeDeviceSignIn.mockResolvedValue({
      ok: true,
      profileId: "github-copilot:octocat",
      outcome: "reconnected",
      created: false,
      expiresAt: 0,
      login: "octocat",
    });
    await start("github-copilot:octocat", "operator", { isOperator: true });
    await mocks.complete?.({
      tokens: { access: "a", refresh: "r", expires: 1 }, // secret-scan-ok: synthetic fixture
      originProfileId: "github-copilot:octocat",
    });
    expect(mocks.completeDeviceSignIn).toHaveBeenCalledWith(
      expect.not.objectContaining({ preserveOperatorDisable: true }),
    );
    expect(mocks.askTurnOn).not.toHaveBeenCalled();
  });

  it("answers a start the runtime refused as a failed start, in its words", async () => {
    mocks.start.mockResolvedValue({ ok: false, error: "Sign-ins with GitHub are already waiting." });
    const respond = vi.fn();
    await startProviderDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      profileId: undefined,
      starter: "operator",
      isOperator: true,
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
