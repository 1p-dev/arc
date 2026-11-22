import { describe, expect, it, vi } from "vitest";
import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";
import { executeSignIn, executeSignInStatus, type SignInContext } from "./providers-sign-in.js";

/**
 * `providers` action=sign_in and action=sign_in_status, the agent's way to "Sign in with GitHub" for GitHub Copilot.
 * Pinned: only GitHub Copilot signs in from the chat, and a reconnect names one of its accounts; the agent is given the
 * link and the code for the operator, never a device code or a token; reading a sign-in names it by its id alone; a
 * finished sign-in names the account and its uses held for the operator's yes.
 */

function context(answers: Record<string, unknown>): SignInContext & { request: ReturnType<typeof vi.fn> } {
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
  return { accountsPage: "/admin/accounts", withGateway: async (run) => await run(client), request };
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

describe("providers action=sign_in", () => {
  it("starts GitHub Copilot's sign-in and gives the agent the link and the code for the operator", async () => {
    const ctx = context({ "onboard.oauth.start": STARTED });
    const result = await executeSignIn({ provider: "GitHub-Copilot" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.start", { provider: "github-copilot" });
    expect(result).toMatchObject({
      status: "ok",
      signInId: "boot.1.uuid",
      code: "WDJB-MJHT",
      url: "https://github.com/login/device",
      expiresAt: new Date(STARTED.expiresAt).toISOString(),
    });
    expect(noteOf(result)).toContain("Never ask for their GitHub password or a token");
  });

  it("signs a Copilot account back in, and refuses an account of another provider", async () => {
    const ctx = context({ "onboard.oauth.start": STARTED });
    await executeSignIn({ provider: "github-copilot", profileId: "github-copilot:work" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.start", {
      provider: "github-copilot",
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

  it("reads the sign-in by its id alone, and says it is waiting", async () => {
    const ctx = context({ "onboard.oauth.status": pending });
    const result = await executeSignInStatus({ signInId: " boot.1.uuid " }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("onboard.oauth.status", { sessionId: "boot.1.uuid" });
    expect(result).toMatchObject({ status: "ok", signIn: "pending", code: "WDJB-MJHT" });
  });

  it("names the account a finished sign-in wrote, and the uses held for the operator's yes", async () => {
    const ctx = context({
      "onboard.oauth.status": { ...pending, status: "done", profileId: "github-copilot:octocat" },
      "providers.usedFor": {
        rows: [
          { kind: "chat", label: "Chat", routable: true },
          { kind: "image-description", label: "Describing images", routable: false, held: true },
        ],
      },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(ctx.request).toHaveBeenCalledWith("providers.usedFor", { profileId: "github-copilot:octocat" });
    expect(result).toMatchObject({ status: "ok", signIn: "done", profileId: "github-copilot:octocat" });
    expect(noteOf(result)).toContain("Describing images");
    expect(noteOf(result)).toContain("providers(action=use_for)");
  });

  it("says how a sign-in ended without an account, in the runtime's words", async () => {
    const ctx = context({
      "onboard.oauth.status": { ...pending, status: "denied", error: "The sign-in was declined on GitHub." },
    });
    const result = await executeSignInStatus({ signInId: "boot.1.uuid" }, ctx);
    expect(result).toMatchObject({ status: "ok", signIn: "denied" });
    expect(noteOf(result)).toContain("The sign-in was declined on GitHub.");
  });

  it("needs an id, and reports one the runtime does not hold", async () => {
    const ctx = context({ "onboard.oauth.status": new Error("No sign-in with that id is waiting here") });
    expect(await executeSignInStatus({}, ctx)).toMatchObject({ status: "error", error: "invalid_params" });
    expect(ctx.request).not.toHaveBeenCalled();
    expect(await executeSignInStatus({ signInId: "made-up" }, ctx)).toMatchObject({
      status: "error",
      error: "not_found",
    });
  });
});
