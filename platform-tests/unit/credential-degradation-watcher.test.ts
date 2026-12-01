import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  askOperator: vi.fn(),
  cancelOperatorRequest: vi.fn(),
}));

vi.mock("../../runtime/src/channels/operator/registry.js", () => ({
  askOperator: mocks.askOperator,
  cancelOperatorRequest: mocks.cancelOperatorRequest,
}));

import {
  formatCredentialDegradationAlert,
  handleCredentialDegradation,
} from "../../runtime/src/gateway/player-one-registrations/credential-degradation-watcher.js";
import type { CredentialDegradationEvent } from "player-one/plugin-sdk/vault";

const api = { logger: { warn: vi.fn() } } as never;

// Typed as the event the watcher is actually handed, so the fixture's warning
// codes are checked against `SecretResolverWarningCode` rather than widened to
// `string` by inference.
const event: CredentialDegradationEvent = {
  reason: "startup",
  atMs: 123,
  consumers: [
    {
      path: "channels.telegram.accounts.main.botToken",
      code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
      message: "native Vault item is unavailable",
    },
    {
      path: "channels.slack.botToken",
      code: "CHANNEL_SECRET_UNRESOLVED_DISABLED",
      message: "secret did not resolve",
    },
  ],
};

describe("credential degradation watcher (#442)", () => {
  beforeEach(() => {
    mocks.askOperator.mockReset();
    mocks.cancelOperatorRequest.mockReset();
    mocks.askOperator.mockResolvedValue({ requestId: "req-1", token: "t" });
    mocks.cancelOperatorRequest.mockResolvedValue(undefined);
  });

  it("pages the operator once per event at critical urgency, as a notify-only request", async () => {
    await handleCredentialDegradation(api, event);
    expect(mocks.askOperator).toHaveBeenCalledTimes(1);
    const params = mocks.askOperator.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params.urgency).toBe("urgent");
    expect(typeof params.reason).toBe("string");
    expect(String(params.reason).trim().length).toBeGreaterThan(0);
    expect(params.expectReply).toBe(false);
    // No channel restriction: the in-app row always lands first, external
    // channels are best effort, so a broken Telegram cannot block the page.
    expect(params.channels).toBeUndefined();
    expect(String(params.question)).toContain("channels.telegram.accounts.main.botToken");
    expect(String(params.question)).toContain("channels.slack.botToken");
    expect(mocks.cancelOperatorRequest).toHaveBeenCalledWith({
      requestId: "req-1",
      reason: "notify_only",
    });
  });

  it("ignores an empty event", async () => {
    await handleCredentialDegradation(api, { ...event, consumers: [] });
    expect(mocks.askOperator).not.toHaveBeenCalled();
  });

  it("logs and swallows a delivery failure", async () => {
    mocks.askOperator.mockRejectedValueOnce(new Error("db locked"));
    await expect(handleCredentialDegradation(api, event)).resolves.toBeUndefined();
    expect((api as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalled();
  });

  it("names each path once even when the warning message begins with it", () => {
    const text = formatCredentialDegradationAlert({
      ...event,
      consumers: [
        {
          path: "channels.slack.botToken",
          code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
          message: "channels.slack.botToken: native Vault item is unavailable",
        },
      ],
    });
    expect(text.split("channels.slack.botToken")).toHaveLength(2);
    expect(text).toContain("- channels.slack.botToken: native Vault item is unavailable");
  });

  it("words single and multiple consumers differently and names the phase", () => {
    const one = formatCredentialDegradationAlert({ ...event, consumers: [event.consumers[0]!] });
    expect(one).toContain("A configured credential did not resolve at start-up");
    const two = formatCredentialDegradationAlert({ ...event, reason: "reload" });
    expect(two).toContain("2 configured credentials did not resolve after a configuration reload");
  });
});
