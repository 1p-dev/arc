import { describe, expect, it } from "vitest";
import { describeProviderIssue, presentProviderIssue } from "./provider-issue.js";

describe("provider issue presentation", () => {
  it("keeps the router verdict while applying Z.AI billing recovery copy", () => {
    const issue = describeProviderIssue({
      provider: "zai",
      credentialType: "api_key",
      error: new Error("429 Insufficient balance or no resource package. Please recharge."),
    });

    expect(issue).toMatchObject({
      reason: "billing",
      title: "Z.AI balance exhausted",
      action: "add_credits",
      attention: true,
    });
  });

  it("gives a reused ChatGPT refresh token a reconnect action", () => {
    const issue = describeProviderIssue({
      provider: "openai-codex",
      credentialType: "oauth",
      error: new Error(
        '401 {"error":{"message":"Your refresh token has already been used to generate a new access token.","code":"refresh_token_reused"}}',
      ),
    });

    expect(issue).toMatchObject({
      reason: "auth",
      title: "ChatGPT sign-in expired",
      action: "reconnect",
      attention: true,
    });
  });

  it("does not turn a transient overload into an operator alert", () => {
    const issue = presentProviderIssue({
      provider: "anthropic",
      reason: "overloaded",
      activeAccountState: true,
    });

    expect(issue).toMatchObject({ reason: "overloaded", severity: "warning", attention: false });
  });

  it("redacts secrets from diagnostic detail", () => {
    const issue = presentProviderIssue({
      provider: "openai",
      reason: "auth",
      detail: "Authorization: Bearer example-sensitive-value-for-redaction",
    });

    expect(issue.detail).not.toContain("example-sensitive-value-for-redaction");
  });
});
