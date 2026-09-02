import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectCredentialDegradation,
  emitCredentialDegradation,
  getStartupCredentialDegradation,
  onCredentialDegradation,
  resetCredentialDegradationStateForTest,
  type CredentialDegradationEvent,
} from "./degradation-events.js";
import type { SecretResolverWarning } from "./runtime-shared.js";

const tgRef: SecretResolverWarning = {
  code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
  path: "channels.telegram.accounts.main.botToken",
  message: "native Easy Vault item is unavailable",
};
const slackRef: SecretResolverWarning = {
  code: "CHANNEL_SECRET_UNRESOLVED_DISABLED",
  path: "channels.slack.botToken",
  message: "secret did not resolve",
};
const benign: SecretResolverWarning = {
  code: "SECRETS_REF_OVERRIDES_PLAINTEXT",
  path: "models.providers.openai.apiKey",
  message: "ref overrides plaintext",
};

describe("credential degradation events (#442)", () => {
  beforeEach(() => {
    resetCredentialDegradationStateForTest();
  });

  it("announces every degraded consumer at startup and ignores benign warnings", () => {
    const event = collectCredentialDegradation({
      warnings: [benign, tgRef, slackRef],
      reason: "startup",
      atMs: 1000,
    });
    expect(event).not.toBeNull();
    expect(event?.reason).toBe("startup");
    expect(event?.consumers.map((c) => c.path)).toEqual([tgRef.path, slackRef.path]);
    expect(event?.consumers[0]?.code).toBe("NATIVE_VAULT_REF_UNRESOLVED_DISABLED");
  });

  it("returns null and retains no startup event when nothing is degraded", () => {
    expect(
      collectCredentialDegradation({ warnings: [benign], reason: "startup", atMs: 1 }),
    ).toBeNull();
    expect(getStartupCredentialDegradation()).toBeNull();
  });

  it("dedupes repeated warnings for the same path", () => {
    const event = collectCredentialDegradation({
      warnings: [tgRef, { ...tgRef, message: "again" }],
      reason: "startup",
      atMs: 1,
    });
    expect(event?.consumers).toHaveLength(1);
  });

  it("on reload announces only newly degraded consumers, then again after recovery", () => {
    // Startup: both broken.
    collectCredentialDegradation({ warnings: [tgRef, slackRef], reason: "startup", atMs: 1 });
    // Reload with the same damage: nothing new, do not re-page.
    expect(
      collectCredentialDegradation({ warnings: [tgRef, slackRef], reason: "reload", atMs: 2 }),
    ).toBeNull();
    // Slack recovers, telegram still broken: still nothing new.
    expect(
      collectCredentialDegradation({ warnings: [tgRef], reason: "reload", atMs: 3 }),
    ).toBeNull();
    // Slack breaks again: announce slack only.
    const again = collectCredentialDegradation({
      warnings: [tgRef, slackRef],
      reason: "reload",
      atMs: 4,
    });
    expect(again?.consumers.map((c) => c.path)).toEqual([slackRef.path]);
  });

  it("retains the startup event and replays it to a late subscriber", () => {
    const startup = collectCredentialDegradation({
      warnings: [tgRef],
      reason: "startup",
      atMs: 10,
    });
    expect(startup).not.toBeNull();
    emitCredentialDegradation(startup as CredentialDegradationEvent);
    // Subscribed after the fact (plugins and notices are wired later in boot).
    const late = vi.fn();
    onCredentialDegradation(late, { replayStartup: true });
    expect(late).toHaveBeenCalledTimes(1);
    expect(late.mock.calls[0]?.[0]).toEqual(startup);
    // Without replay a late subscriber sees nothing until the next event.
    const plain = vi.fn();
    onCredentialDegradation(plain);
    expect(plain).not.toHaveBeenCalled();
  });

  it("a fresh clean startup clears the retained startup event", () => {
    collectCredentialDegradation({ warnings: [tgRef], reason: "startup", atMs: 1 });
    collectCredentialDegradation({ warnings: [], reason: "startup", atMs: 2 });
    const late = vi.fn();
    onCredentialDegradation(late, { replayStartup: true });
    expect(late).not.toHaveBeenCalled();
  });

  it("isolates a throwing subscriber from the others and from the emitter", () => {
    const bad = vi.fn(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    onCredentialDegradation(bad);
    const unsub = onCredentialDegradation(good);
    const event: CredentialDegradationEvent = {
      reason: "reload",
      atMs: 5,
      consumers: [{ path: tgRef.path, code: tgRef.code, message: tgRef.message }],
    };
    expect(() => emitCredentialDegradation(event)).not.toThrow();
    expect(good).toHaveBeenCalledWith(event);
    unsub();
    emitCredentialDegradation(event);
    expect(good).toHaveBeenCalledTimes(1);
  });
});
