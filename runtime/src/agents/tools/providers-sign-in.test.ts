import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";

/**
 * `providers` action=sign_in and action=sign_in_status, the agent's way to "Sign in with GitHub" for GitHub Copilot.
 * Pinned: only GitHub Copilot signs in from the chat, and a reconnect names one of its accounts; only from the
 * operator's own chats; the gateway puts the code on a card, so the agent is given neither the code nor a link to
 * repeat (security review of lane O3, finding 2), nor ever a device code or a token; the start and every read name the
 * chat, so it reads only its own sign-ins (finding 3); a finished sign-in names the GitHub login, the account and its
 * uses held for the operator's yes.
 */

const devices = vi.hoisted(() => ({ denial: vi.fn((_turn: unknown): string | undefined => undefined) }));
vi.mock("./policy/operator-devices.js", () => ({
  resolveOperatorDeviceDenial: devices.denial,
  describeOperatorDeviceDenial: (denial: string) => `this chat is ${denial}`,
}));

const { executeSignIn, executeSignInStatus } = await import("./providers-sign-in.js");
type Context = Parameters<typeof executeSignIn>[1];

const CHAT = "agent:main:chat-1";

function context(answers: Record<string, unknown>): Context & { request: ReturnType<typeof vi.fn> } {
  const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    const answer = answers[method];
    if (answer instanceof Error) {
      throw answer;
    }
    if (answer === undefined) {
      throw new Error(`unexpected ${method}`);
    }
    return answer;
  });
  const client = { request } as unknown as LoopbackGatewayClient;
  return { accountsPage: "/admin/accounts", sessionKey: CHAT, withGateway: async (run) => await run(client), request };
}

/** A text field of a tool answer, or "" when it has none. */
function textOf(result: unknown, field: "note" | "message"): string {
  const value = (result as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}
const noteOf = (result: unknown) => textOf(result, "note");
const messageOf = (result: unknown) => textOf(result, "message");

const STARTED = {
  authUrl: "https://github.com/login/device",
  sessionId: "boot.1.uuid",
  flowType: "device",
  userCode: "WDJB-MJHT",
  expiresAt: 1_800_000_000_000,
};

beforeEach(() => {
  devices.denial.mockReset();
  devices.denial.mockReturnValue(undefined);
});

describe("providers action=sign_in", () => {
  it("starts GitHub Copilot's sign-in for this chat, and leaves the code and the link to the gateway's card", async () => {
    const ctx = context({ "onboard.oauth.start": STARTED });
    const result = await executeSignIn({ provider: "GitHub-Copilot" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.start", {
      provider: "github-copilot",
      agentSessionKey: CHAT,
    });
    expect(result).toMatchObject({
      status: "ok",
      signInId: "boot.1.uuid",
      expiresAt: new Date(STARTED.expiresAt).toISOString(),
    });
    // Nothing the agent could repeat, or alter, reaches it.
    expect(JSON.stringify(result)).not.toContain("WDJB-MJHT");
    expect(JSON.stringify(result)).not.toContain("github.com/login/device");
    expect(noteOf(result)).toContain("A card in this chat shows the operator");
    expect(noteOf(result)).toContain("only if GitHub's page names Arc");
    expect(noteOf(result)).toContain("Never ask for their GitHub password or a token");
  });

  it("starts nothing for a sandboxed session, even in the operator's own chat", async () => {
    const ctx = { ...context({ "onboard.oauth.start": STARTED }), sandboxed: true };
    const result = await executeSignIn({ provider: "github-copilot" }, ctx);
    expect(result).toMatchObject({ status: "error", error: "sandboxed" });
    expect(ctx.request).not.toHaveBeenCalled();
  });

  it("starts nothing from a chat that is not the operator's own", async () => {
    devices.denial.mockReturnValue("channel-stranger");
    const ctx = context({ "onboard.oauth.start": STARTED });
    const result = await executeSignIn({ provider: "github-copilot" }, ctx);
    expect(result).toMatchObject({ status: "error", error: "operator_only" });
    expect(messageOf(result)).toContain("/admin/accounts");
    expect(ctx.request).not.toHaveBeenCalled();

    devices.denial.mockReturnValue(undefined);
    const noChat = { ...context({ "onboard.oauth.start": STARTED }), sessionKey: "" };
    expect(await executeSignIn({ provider: "github-copilot" }, noChat)).toMatchObject({ error: "operator_only" });
    expect(noChat.request).not.toHaveBeenCalled();
  });

  it("signs a Copilot account back in, and refuses an account of another provider", async () => {
    const ctx = context({ "onboard.oauth.start": STARTED });
    await executeSignIn({ provider: "github-copilot", profileId: "github-copilot:work" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.start", {
      provider: "github-copilot",
      agentSessionKey: CHAT,
      profileId: "github-copilot:work",
    });
    const refused = await executeSignIn({ provider: "github-copilot", profileId: "anthropic:default" }, ctx);
    expect(refused).toMatchObject({ status: "error", error: "invalid_params" });
    expect(ctx.request).toHaveBeenCalledTimes(1);
  });

  it("leaves every other provider's sign-in on the Accounts page", async () => {
    for (const provider of ["anthropic", "openai-codex", "", undefined, "github-copilot-evil"]) {
      const ctx = context({ "onboard.oauth.start": STARTED });
      const result = await executeSignIn({ provider }, ctx);
      expect(result).toMatchObject({ status: "error", error: "not_supported" });
      expect(messageOf(result)).toContain("/admin/accounts");
      expect(ctx.request).not.toHaveBeenCalled();
    }
  });

  it("passes on the runtime's refusal in its own words", async () => {
    const ctx = context({
      "onboard.oauth.start": new Error("Sign-ins with GitHub are already waiting for a code to be entered"),
    });
    expect(await executeSignIn({ provider: "github-copilot" }, ctx)).toMatchObject({
      status: "error",
      error: "sign_in_failed",
      message: "Sign-ins with GitHub are already waiting for a code to be entered",
    });
  });
});

describe("providers action=sign_in_status", () => {
  const pending = {
    sessionId: "boot.1.uuid",
    status: "pending",
    userCode: "WDJB-MJHT",
    verificationUri: "https://github.com/login/device",
    expiresAt: 1_800_000_000_000,
  };

  it("reads the sign-in as this chat, and says it is waiting without the code", async () => {
    const ctx = context({ "onboard.oauth.status": pending });
    const result = await executeSignInStatus({ signInId: " boot.1.uuid " }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.status", {
      sessionId: "boot.1.uuid",
      agentSessionKey: CHAT,
    });
    expect(result).toMatchObject({ status: "ok", signIn: "pending" });
    expect(JSON.stringify(result)).not.toContain("WDJB-MJHT");
  });

  it("names the GitHub login, the account and the uses held for the operator's yes once done", async () => {
    const ctx = context({
      "onboard.oauth.status": { ...pending, status: "done", profileId: "github-copilot:octocat", login: "octocat" },
      "providers.usedFor": {
        rows: [
          { kind: "chat", label: "Chat", routable: true },
          { kind: "image-description", label: "Describing images", routable: false, held: true },
        ],
      },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("providers.usedFor", { profileId: "github-copilot:octocat" });
    expect(result).toMatchObject({
      status: "ok",
      signIn: "done",
      profileId: "github-copilot:octocat",
      login: "octocat",
    });
    expect(noteOf(result)).toContain("Signed in to GitHub as octocat");
    expect(noteOf(result)).toContain("Describing images");
    expect(noteOf(result)).toContain("providers(action=use_for)");
  });

  it("sends the agent to the card when chat was left off because it ends the free trial", async () => {
    const ctx = context({
      "onboard.oauth.status": { ...pending, status: "done", profileId: "github-copilot:octocat", login: "octocat" },
      "providers.usedFor": { chatEndsTrial: true, rows: [{ kind: "chat", label: "Chat", routable: false }] },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(noteOf(result)).toContain("ends the operator's Player One free trial");
    expect(noteOf(result)).toContain('kinds: ["chat"]');
  });

  it("reports when a switched-off provider or account stayed off and a turn-on approval card is pending", async () => {
    const ctx = context({
      "onboard.oauth.status": {
        ...pending,
        status: "done",
        profileId: "github-copilot:octocat",
        login: "octocat",
        providerStayedOff: true,
        accountStayedOff: true,
        turnOnApprovalId: "card-sign-in-1",
      },
      "providers.usedFor": { rows: [{ kind: "chat", label: "Chat", routable: true }] },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(result).toMatchObject({
      status: "ok",
      signIn: "done",
      profileId: "github-copilot:octocat",
      providerStayedOff: true,
      accountStayedOff: true,
      turnOnPending: true,
      turnOnApprovalId: "card-sign-in-1",
    });
    expect(noteOf(result)).toContain("stayed off");
    expect(noteOf(result)).toContain("approval card in this chat");
    expect(noteOf(result)).not.toContain("models are offered now");
  });

  it("says how a sign-in ended without an account, in the runtime's words", async () => {
    const ctx = context({
      "onboard.oauth.status": { ...pending, status: "denied", error: "The sign-in was declined on GitHub." },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(result).toMatchObject({ status: "ok", signIn: "denied" });
    expect(noteOf(result)).toContain("The sign-in was declined on GitHub.");
  });

  it("needs an id, and reports one the runtime does not hold for this chat", async () => {
    const ctx = context({ "onboard.oauth.status": new Error("No sign-in with that id is waiting here") });
    expect(await executeSignInStatus({}, ctx)).toMatchObject({ status: "error", error: "invalid_params" });
    expect(ctx.request).not.toHaveBeenCalled();
    expect(await executeSignInStatus({ signInId: "made-up" }, ctx)).toMatchObject({
      status: "error",
      error: "not_found",
    });
  });
});
