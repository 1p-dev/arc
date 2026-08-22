import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectCredentialDegradation,
  emitCredentialDegradation,
  resetCredentialDegradationStateForTest,
  type CredentialDegradationEvent,
} from "../secrets/degradation-events.js";
import {
  describeCredentialConsumer,
  formatCredentialDegradationNotice,
  installCredentialDegradationNotices,
} from "./credential-degradation-notices.js";

const event: CredentialDegradationEvent = {
  reason: "startup",
  atMs: 1_700_000_000_000,
  consumers: [
    {
      path: "channels.telegram.accounts.main.botToken",
      code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
      message: "native Easy Vault item is unavailable; this runtime consumer is disabled",
    },
    {
      path: "gateway.auth.token",
      code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
      message: "native Easy Vault item is unavailable",
    },
  ],
};

describe("credential degradation notices (#442)", () => {
  beforeEach(() => {
    resetCredentialDegradationStateForTest();
  });

  it("names consumers the way a person would", () => {
    expect(describeCredentialConsumer("channels.telegram.accounts.main.botToken")).toBe(
      "Telegram (main)",
    );
    expect(describeCredentialConsumer("channels.slack.botToken")).toBe("Slack");
    expect(describeCredentialConsumer("channels.slack.appToken")).toBe("Slack");
    expect(describeCredentialConsumer("gateway.auth.token")).toBe("Gateway auth");
    expect(describeCredentialConsumer("models.providers.openai.apiKey")).toBe("Openai provider");
    expect(describeCredentialConsumer("plugins.entries.brave.config.webSearch.apiKey")).toBe(
      "Brave plugin",
    );
    expect(describeCredentialConsumer("talk.apiKey")).toBe("Talk");
    expect(describeCredentialConsumer("agents.defaults.memorySearch.remote.apiKey")).toBe(
      "Agents Defaults Memory Search Remote",
    );
  });

  it("writes the path and the reason into the notice text", () => {
    const text = formatCredentialDegradationNotice(event.consumers[0]!, "startup");
    expect(text).toContain("Telegram (main)");
    expect(text).toContain("channels.telegram.accounts.main.botToken");
    expect(text).toContain("native Easy Vault item is unavailable");
    expect(text).toContain("at start-up");
    expect(formatCredentialDegradationNotice(event.consumers[0]!, "reload")).toContain(
      "after a configuration reload",
    );
  });

  it("names the path once even though the secrets warning begins with it", () => {
    const text = formatCredentialDegradationNotice(
      {
        path: "channels.slack.botToken",
        code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
        message: "channels.slack.botToken: native Easy Vault item is unavailable",
      },
      "reload",
    );
    expect(text.split("channels.slack.botToken")).toHaveLength(2);
    expect(text).toContain("(native Easy Vault item is unavailable)");
  });

  it("appends one connection-status card per consumer on the main session", () => {
    const append = vi.fn(async (_params: Record<string, unknown>) => ({ ok: true }));
    const unsub = installCredentialDegradationNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    emitCredentialDegradation(event);
    expect(append).toHaveBeenCalledTimes(2);
    const first = append.mock.calls[0]?.[0] ?? {};
    expect(first.sessionKey).toBe("agent:main:main");
    expect(first.type).toBe("connection-status");
    expect(first.severity).toBe("error");
    expect(first.rollupKey).toBe("credential:channels.telegram.accounts.main.botToken");
    expect(first.idempotencyKey).toBe(
      `credential-degraded:${event.atMs}:channels.telegram.accounts.main.botToken`,
    );
    expect(first.data).toMatchObject({
      source: "credentials",
      status: "failed",
      provider: "Telegram (main)",
      path: "channels.telegram.accounts.main.botToken",
      code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
      reason: "startup",
    });
    unsub();
    emitCredentialDegradation(event);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("replays a retained startup event when installed after the activation", () => {
    // The installer runs after startup secrets activation in server.impl.ts.
    const startup = collectCredentialDegradation({
      warnings: event.consumers.map((c) => ({ code: c.code, path: c.path, message: c.message })),
      reason: "startup",
      atMs: 42,
    });
    emitCredentialDegradation(startup as CredentialDegradationEvent); // nobody listening yet
    const append = vi.fn(async () => ({ ok: true }));
    installCredentialDegradationNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("fails open when the append throws or reports failure", () => {
    const append = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("transcript missing");
      })
      .mockImplementationOnce(() => ({ ok: false, error: "session id not resolved" }));
    installCredentialDegradationNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    expect(() => emitCredentialDegradation(event)).not.toThrow();
    expect(append).toHaveBeenCalledTimes(2);
  });
});
