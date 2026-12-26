import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { formatAssistantErrorText } from "../pi-embedded-helpers.js";

/**
 * "Reconnect" copy is earned by evidence of a DEAD sign-in, never by a bare
 * auth-classified dispatch failure (#499; canon/availability.ts doctrine).
 *
 * A stale access token whose refresh chain is fully alive produces exactly the
 * raw messages the generic branch matches ("Provided authentication token is
 * expired" was the live one, mai 2026-08-20), and the platform now rescues
 * that case with a forced refresh (#498) -- so telling the operator to
 * reconnect is wrong twice: the evidence does not support a dead chain, and
 * the remedy is already running.
 *
 * Provider-STATED permanence (revoked key, invalid key, permission_error) is
 * its own evidence class and keeps the reconnect claim. The split keys on the
 * existing matchers, so no new vocabulary is invented here.
 */

function format(errorMessage: string, provider?: string): string | undefined {
  const msg = { stopReason: "error", errorMessage } as unknown as AssistantMessage;
  return formatAssistantErrorText(msg, provider ? { provider } : undefined);
}

describe("auth error copy keys on evidence, not classification", () => {
  it("renders a bare expired-token 401 as transient, with no Reconnect claim", () => {
    const text = format("401 Provided authentication token is expired", "openai-codex");

    expect(text).toBeDefined();
    expect(text).not.toMatch(/reconnect/i);
    expect(text).toMatch(/refresh/i);
  });

  it("renders a generic unauthorized failure without claiming the sign-in is dead", () => {
    const text = format("unauthorized");

    expect(text).toBeDefined();
    expect(text).not.toMatch(/reconnect/i);
    expect(text).not.toMatch(/no longer valid/i);
  });

  it("keeps the reconnect claim when the provider STATED permanence", () => {
    const text = format("invalid_api_key: the key has been revoked", "openai");

    expect(text).toMatch(/reconnect/i);
  });

  it("keeps the revoked-token copy byte for byte", () => {
    const text = format("OAuth token was revoked by the provider", "openai-codex");

    expect(text).toBe(
      "ChatGPT sign-in is no longer valid because its OAuth token was revoked. Reconnect this ChatGPT account under Admin → Accounts & Pools.",
    );
  });
});
