import { describe, expect, it } from "vitest";
import { classifyFailoverReason, classifyFailoverReasonFromHttpStatus } from "./errors.js";
import { isBillingErrorMessage, isTransientProviderLimitMessage } from "./failover-matches.js";

/**
 * The far end of Anthropic's extra usage (usage credits).
 *
 * While credits pay, the account is served past 100% and there is no error at
 * all -- that half of the change lives in the usage meter. When the monthly cap
 * or the balance is spent, Anthropic refuses with HTTP 429 `rate_limit_error`
 * carrying code `enforced_spend_limit_reached`. The status alone says "rate
 * limit", which would have us retry an account that cannot serve again until
 * the operator raises the cap or the month turns. It is a billing verdict:
 * rotate to a sibling account and bench this one.
 *
 * The controls below are the reason this is a pattern and not a status rule: an
 * ordinary Anthropic 429 must stay a rate limit, and the bare transient throttle
 * must stay transient.
 */
const SPEND_LIMIT_BODY =
  '{"type":"error","error":{"type":"rate_limit_error","message":"You have reached your specified API usage limits.",' +
  '"code":"enforced_spend_limit_reached"}}';

describe("an exhausted extra-usage spend limit is billing, not a rate limit", () => {
  it("classifies the enforced_spend_limit_reached refusal as billing", () => {
    expect(isBillingErrorMessage(SPEND_LIMIT_BODY)).toBe(true);
    expect(classifyFailoverReason(SPEND_LIMIT_BODY)).toBe("billing");
    // The 429 branch consults the body before defaulting to rate_limit; both
    // routes must agree or the dispatcher's verdict depends on which one ran.
    expect(classifyFailoverReasonFromHttpStatus(429, SPEND_LIMIT_BODY)).toBe("billing");
  });

  it("classifies the prose form of the same refusal as billing", () => {
    const prose = "429 Your monthly spend limit reached. Increase it in the Anthropic Console.";
    expect(isBillingErrorMessage(prose)).toBe(true);
    expect(classifyFailoverReasonFromHttpStatus(429, prose)).toBe("billing");
  });

  it("is never mistaken for a transient provider throttle", () => {
    expect(isTransientProviderLimitMessage(SPEND_LIMIT_BODY)).toBe(false);
  });

  it("control: an ordinary Anthropic 429 is still a rate limit", () => {
    const ordinary =
      '{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}';
    expect(isBillingErrorMessage(ordinary)).toBe(false);
    expect(classifyFailoverReasonFromHttpStatus(429, ordinary)).toBe("rate_limit");
  });

  it("control: the bare transient throttle is still transient", () => {
    expect(isTransientProviderLimitMessage("Rate limited")).toBe(true);
    expect(isBillingErrorMessage("Rate limited")).toBe(false);
  });
});
