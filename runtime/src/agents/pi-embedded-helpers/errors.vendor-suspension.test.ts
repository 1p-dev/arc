import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { describeTraceReason, formatDisplacementRemedy } from "../../canon/displacement.js";
import { REASON_POLICY } from "../../canon/reason-policy.js";
import { presentTerminalModelFailure, resolveTerminalModelFailureReason } from "../model-fallback-failure.js";
import { presentProviderIssue } from "../providers/provider-issue.js";
import { classifyFailoverReason, classifyFailoverReasonFromHttpStatus, formatAssistantErrorText } from "./errors.js";

/**
 * A vendor suspension is not a sign-in fault.
 *
 * Seen live: a vendor suspended an account and answered every call with the 403 below. Arc said
 * "Authentication failed ... its sign-in refreshes automatically", then "every
 * usable account was rejected, needs reconnecting", and held an auth_permanent
 * cooldown. Re-enabling, syncing and clearing do not help:
 * only an appeal can. These pin the `suspended` verdict and its words.
 */

const D2_BODY =
  '403: {"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"TOS_VIOLATION","domain":"cloudcode-pa.googleapis.com","metadata":{"uiMessage":"true","appeal_url":"https://antigravity.google.com/appeal","appeal_url_link_text":"Submit Appeal"}}]}}';

function assistantError(errorMessage: string): AssistantMessage {
  return { role: "assistant", content: [], stopReason: "error", errorMessage } as unknown as AssistantMessage;
}

describe("vendor suspension: the suspended verdict", () => {
  it("classifies a real 403 as suspended, from the body and from the status", () => {
    expect(classifyFailoverReason(D2_BODY)).toBe("suspended");
    expect(classifyFailoverReasonFromHttpStatus(403, D2_BODY)).toBe("suspended");
  });

  it("routes exactly as auth_permanent does: only the words differ", () => {
    expect(REASON_POLICY.suspended).toEqual(REASON_POLICY.auth_permanent);
  });

  it("tells the operator the vendor suspended it and where to appeal, never to reconnect", () => {
    const text = formatAssistantErrorText(assistantError(D2_BODY), { provider: "google-antigravity" }) ?? "";
    expect(text).toContain("google-antigravity suspended this account");
    expect(text).toContain("https://antigravity.google.com/appeal");
    expect(text).not.toMatch(/reconnect (?:it|this)|refreshes automatically/i);
  });

  it("names no link when the vendor gave an unsafe one", () => {
    const body = D2_BODY.replace("https://antigravity.google.com/appeal", "javascript:alert(1)");
    const text = formatAssistantErrorText(assistantError(body), { provider: "google-antigravity" }) ?? "";
    expect(text).toContain("appeal with the provider");
    expect(text).not.toContain("javascript:");
  });

  it("keeps suspended through the walk, the trace line and the remedy", () => {
    const attempts = [
      { provider: "google-antigravity", model: "gemini-4-neon-xhigh", error: D2_BODY, reason: "suspended" as const },
      { provider: "google-antigravity", model: "gemini-4-carbon", error: D2_BODY, reason: "suspended" as const },
    ];
    expect(resolveTerminalModelFailureReason(attempts)).toBe("suspended");
    expect(describeTraceReason("suspended")).toBe("suspended by the provider, the account owner can appeal");
    expect(formatDisplacementRemedy(["suspended"])).toContain("appeal the suspension with the provider");
    expect(formatDisplacementRemedy(["suspended"])).not.toContain("reconnect");
  });

  it("ends a walk that only met the suspension with a suspended card, not an unreadable error (#997 review P2-1)", () => {
    const card = presentTerminalModelFailure({
      attempts: [
        {
          provider: "google-antigravity",
          model: "gemini-4-neon-xhigh",
          error: D2_BODY,
          reason: "suspended",
          status: 403,
          dispatched: true,
        },
      ],
      fallbackConfigured: false,
    });
    expect(card.reason).toBe("suspended");
    expect(card.title).toBe("Google Antigravity suspended this account");
    expect(card.message).toContain("https://antigravity.google.com/appeal");
    expect(card.message).not.toMatch(/try again|reconnect (?:it|this)|could not read/i);
    expect(card.action).toEqual({ label: "Review accounts", path: "/admin/accounts" });
  });

  it("presents an appeal, not a reconnect, on the provider issue card", () => {
    const issue = presentProviderIssue({ provider: "google-antigravity", reason: "suspended" });
    expect(issue.action).toBe("appeal");
    expect(issue.message).toContain("reconnecting will not help");
  });
});
