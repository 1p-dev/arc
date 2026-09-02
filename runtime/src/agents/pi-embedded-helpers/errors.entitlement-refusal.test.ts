import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  classifyFailoverReason,
  classifyFailoverReasonFromHttpStatus,
  formatAssistantErrorText,
} from "./errors.js";
import { isBillingErrorMessage } from "./failover-matches.js";

/**
 * A provider's ENTITLEMENT refusal is not a credential failure.
 *
 * Live evidence (mai, 2026-08-31 18:39:42, runId chatcmpl_c1822eca): x.ai
 * answered 403 with its own actionable sentence and the platform told the
 * operator to re-sign-in, advice that cannot fix a credits entitlement. A fresh
 * valid OAuth profile had been written a minute earlier (18:38), so the
 * re-sign-in cycle it prescribed had already run and changed nothing.
 *
 *   rawError=403 "You have run out of credits or need a Grok subscription.
 *                 Add credits at https://grok.com/?_s=usage or upgrade at
 *                 https://grok.com/supergrok."
 *   error=Authentication failed for xai; its sign-in refreshes automatically.
 *         If this repeats, check Settings → Providers.
 *
 * Two things were wrong and both are pinned here. The CLASSIFIER collapsed the
 * refusal into `auth`, whose reason-policy carries `oauthRefreshRescue: true` --
 * so the wrong bucket is what actually spent the operator's sign-in, not merely
 * what worded the advice. And the COPY threw away the only sentence in the whole
 * exchange that named a remedy the operator could act on.
 *
 * The controls are the other half of the same taxonomy: a bare 401 with no body
 * of its own still gets the re-sign-in advice, because for that failure it is
 * the true remedy.
 */

const XAI_403_BODY =
  '403 "You have run out of credits or need a Grok subscription. ' +
  'Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok."';

function assistantError(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage,
  } as unknown as AssistantMessage;
}

describe("a 4xx that states its own entitlement problem is billing, not auth", () => {
  it("the live x.ai 403 classifies as billing, from the body and from the status", () => {
    expect(isBillingErrorMessage(XAI_403_BODY)).toBe(true);
    expect(classifyFailoverReason(XAI_403_BODY)).toBe("billing");
    // The status-driven route is the one the dispatcher takes when the provider
    // hands back a structured status; it must agree with the text route.
    expect(classifyFailoverReasonFromHttpStatus(403, XAI_403_BODY)).toBe("billing");
  });

  it("the user-facing copy carries the provider's own remedy, not the re-sign-in advice", () => {
    const text = formatAssistantErrorText(assistantError(XAI_403_BODY), {
      provider: "xai",
      model: "grok-4.6",
    });

    // The defect, verbatim from the journal.
    expect(text).not.toContain("its sign-in refreshes automatically");
    expect(text).not.toContain("Settings → Providers");
    // The provider named, and the provider's own actionable sentence kept whole.
    expect(text).toContain("xai");
    expect(text).toContain("You have run out of credits or need a Grok subscription.");
    expect(text).toContain("https://grok.com/supergrok");
  });

  it("the entitlement vocabulary: credits and subscription refusals, however the provider words them", () => {
    for (const body of [
      "403 You are out of credits.",
      "You have run out of credits.",
      "402 Please add credits to continue.",
      "You need a Pro subscription to use this model.",
      "429 Purchase credits to continue.",
    ]) {
      expect(isBillingErrorMessage(body), body).toBe(true);
    }
  });

  it("CONTROL: a body that states the problem and no remedy keeps OUR copy, which has one", () => {
    // "insufficient credits" is a verdict, not advice. Surfacing it verbatim
    // would swap a sentence carrying a remedy for one carrying none, which is
    // the opposite of the fix; the generic billing copy keeps its bytes.
    const text = formatAssistantErrorText(assistantError("402 insufficient credits"), {
      provider: "Anthropic",
      model: "claude-3-5-sonnet",
    });
    expect(text).toBe(
      "⚠️ Anthropic (claude-3-5-sonnet) returned a billing error — your API key has run out of credits or has an insufficient balance. Check your Anthropic billing dashboard and top up or switch to a different API key.",
    );
  });

  it("CONTROL: a bare 401 keeps the re-sign-in advice -- for a token failure that IS the remedy", () => {
    const bare401 = '401 "Unauthorized"';
    expect(classifyFailoverReasonFromHttpStatus(401, bare401)).toBe("auth");
    expect(classifyFailoverReason(bare401)).toBe("auth");
    expect(formatAssistantErrorText(assistantError(bare401), { provider: "xai" })).toBe(
      "Authentication failed for xai; its sign-in refreshes automatically. If this repeats, check Settings → Providers.",
    );
  });

  it("CONTROL: a stated-permanent 403 stays auth_permanent -- a revoked key is not a billing problem", () => {
    const revoked = '403 "permission_error: your api key has been revoked"';
    expect(classifyFailoverReasonFromHttpStatus(403, revoked)).toBe("auth_permanent");
  });

  it("CONTROL: a 403 naming a model keeps its model-scoped class, ahead of both", () => {
    const regionGate = '403 "The model grok-4.5 is not available in your region."';
    expect(classifyFailoverReasonFromHttpStatus(403, regionGate)).toBe("model_not_found");
  });
});
