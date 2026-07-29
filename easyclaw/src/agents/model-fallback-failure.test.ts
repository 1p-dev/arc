import { describe, expect, it } from "vitest";
import { presentTerminalModelFailure } from "./model-fallback-failure.js";

describe("presentTerminalModelFailure", () => {
  it("turns an auth-only failure into provider reconnect guidance", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: "401 invalid oauth token",
          reason: "auth",
        },
      ],
    });

    expect(result).toMatchObject({
      reason: "auth",
      provider: "anthropic",
      title: "Claude credentials rejected",
      action: { label: "Reconnect provider", path: "/settings/providers" },
    });
    expect(result.message).toContain("Reconnect this Claude account");
    expect(result.message).not.toContain("401");
  });

  it.each([
    {
      reason: "billing" as const,
      title: "Claude credits exhausted",
      actionPath: "/settings/providers",
    },
    {
      reason: "rate_limit" as const,
      title: "Claude usage limit reached",
      actionPath: "/settings/providers",
    },
    {
      reason: "model_not_found" as const,
      title: "No working model is configured",
      actionPath: "/settings/models",
    },
  ])("uses distinct $reason recovery copy", ({ reason, title, actionPath }) => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: `raw ${reason} provider response`,
          reason,
        },
      ],
    });

    expect(result.title).toBe(title);
    expect(result.action.path).toBe(actionPath);
    expect(result.message).not.toContain(`raw ${reason}`);
  });
});
