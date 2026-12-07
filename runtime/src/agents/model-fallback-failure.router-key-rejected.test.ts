// The card for the 6 Dec 2026 outage (T-1206): Claude's router refused Arc's key while ChatGPT was on its weekly
// limit. Every attempt scored rate_limit, so the card said "Every configured provider is rate-limited" and sent the
// operator to wait for a reset. A router that refused the key now leads the card and is named; the wait still stands
// for the limited provider, and the reason (which routing reads) is unchanged.

import { describe, expect, it } from "vitest";
import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  presentTerminalModelFailure,
} from "./model-fallback-failure.js";
import type { FallbackAttempt } from "./model-fallback.types.js";

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

const outageAttempts: FallbackAttempt[] = [
  {
    provider: "anthropic",
    model: "claude-opus-5-5",
    error:
      "Provider anthropic is in cooldown: CLIProxyAPI rejected Arc's key (401), so 2 Claude accounts (Studio · via CLIProxyAPI, Home · via CLIProxyAPI) fail auth through it until the key is fixed under Admin → Accounts; waiting will not help. Your Claude account (D1 · via CLIProxyAPI) hit its weekly usage limit; it is usable again in about 2 hours (00:13 UTC).",
    reason: "rate_limit",
    until: NOW + 2 * HOUR,
    keyRejectedBy: ["CLIProxyAPI"],
  },
  {
    provider: "openai-codex",
    model: "gpt-6.2-astra",
    error:
      "Provider openai-codex is in cooldown: Your ChatGPT account (SENT · via CLIProxyAPI) hit its weekly usage limit; it is usable again in about 3 days (10:53 UTC).",
    reason: "rate_limit",
    until: NOW + 72 * HOUR,
  },
];

describe("presentTerminalModelFailure: a router that refused Arc's key", () => {
  it("says the connection needs attention and names the router, keeping the wait for the limited ones", () => {
    const result = presentTerminalModelFailure({ attempts: outageAttempts, now: NOW });
    expect(result.reason).toBe("rate_limit");
    expect(result.title).toBe("Provider connections need attention");
    expect(result.message).toMatch(
      /^CLIProxyAPI rejected Arc's key, so the accounts behind it fail auth until the key is fixed under Admin → Accounts\. Wait for /,
    );
    expect(result.action).toEqual({ label: "Review accounts", path: "/admin/accounts" });
    expect(result.why.startsWith("CLIProxyAPI rejected Arc's key")).toBe(true);
  });

  it("is the line the chat shows, not 'rate-limited'", () => {
    const text = formatTerminalModelFailureForUser(
      createModelFallbackFailureError({ message: "All models failed (2)", attempts: outageAttempts }),
    );
    expect(text.startsWith("⚠️ Provider connections need attention. CLIProxyAPI rejected Arc's key")).toBe(true);
    expect(text).not.toContain("rate-limited");
  });

  it("leaves a walk with no rejected key as it was", () => {
    const attempts = outageAttempts.map(({ keyRejectedBy: _dropped, ...attempt }) => attempt);
    const result = presentTerminalModelFailure({ attempts, now: NOW });
    expect(result.title).toBe("Every configured provider is rate-limited");
    expect(result.message).not.toContain("rejected Arc's key");
  });
});
