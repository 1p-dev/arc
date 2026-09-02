import { describe, expect, it } from "vitest";
import { VaultLeaseStore } from "./leases.js";

describe("vault leases", () => {
  it("binds leases to caller, session, consumer and purpose", () => {
    let now = 1_000;
    const leases = new VaultLeaseStore({ now: () => now });
    const token /* secret-scan-ok */ = leases.mint({
      itemId: "item-a",
      itemVersion: 3,
      principalId: "agent-a",
      sessionKey: "session-a",
      consumer: "provider:openai",
      purpose: "chat completion",
      ttlMs: 5_000,
      maxUses: 1,
    });

    expect(token).toMatch(/^vault-lease:/);
    expect(() =>
      leases.consume(token, {
        principalId: "agent-b",
        sessionKey: "session-a",
        consumer: "provider:openai",
        purpose: "chat completion",
      }),
    ).toThrow(/binding/i);
    expect(() =>
      leases.consume(token, {
        principalId: "agent-a",
        sessionKey: "session-b",
        consumer: "provider:openai",
        purpose: "chat completion",
      }),
    ).toThrow(/binding/i);
    expect(() =>
      leases.consume(token, {
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "provider:anthropic",
        purpose: "chat completion",
      }),
    ).toThrow(/binding/i);
    expect(() =>
      leases.consume(token, {
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "provider:openai",
        purpose: "image generation",
      }),
    ).toThrow(/binding/i);

    expect(
      leases.consume(token, {
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "provider:openai",
        purpose: "chat completion",
      }),
    ).toMatchObject({ itemId: "item-a", itemVersion: 3 });
    expect(() =>
      leases.consume(token, {
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "provider:openai",
        purpose: "chat completion",
      }),
    ).toThrow(/invalid|expired/i);
    now += 1;
  });

  it("expires leases and enforces use limits", () => {
    let now = 10;
    const leases = new VaultLeaseStore({ now: () => now });
    const binding = {
      principalId: "agent-a",
      sessionKey: "session-a",
      consumer: "tool-a",
      purpose: "request-a",
    };
    const token /* secret-scan-ok */ = leases.mint({
      itemId: "item-a",
      itemVersion: 1,
      ...binding,
      ttlMs: 10,
      maxUses: 2,
    });
    expect(leases.consume(token, binding)).toMatchObject({ remainingUses: 1 });
    now = 21;
    expect(() => leases.consume(token, binding)).toThrow(/expired/i);
  });

  it("invalidates every outstanding lease after rotation or revocation", () => {
    const leases = new VaultLeaseStore();
    const base = {
      itemId: "item-a",
      itemVersion: 1,
      principalId: "agent-a",
      sessionKey: "session-a",
      consumer: "tool-a",
      purpose: "request-a",
      ttlMs: 10_000,
      maxUses: 1,
    };
    const first = leases.mint(base);
    const second = leases.mint(base);

    expect(leases.invalidateItem("item-a")).toBe(2);
    expect(() => leases.consume(first, base)).toThrow(/invalid/i);
    expect(() => leases.consume(second, base)).toThrow(/invalid/i);
  });

  it("caps caller-selected lease lifetime and use count", () => {
    const leases = new VaultLeaseStore({ maxTtlMs: 60_000, maxUses: 3 });
    expect(() =>
      leases.mint({
        itemId: "item-a",
        itemVersion: 1,
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "tool-a",
        purpose: "request-a",
        ttlMs: 60_001,
        maxUses: 1,
      }),
    ).toThrow(/ttl/i);
    expect(() =>
      leases.mint({
        itemId: "item-a",
        itemVersion: 1,
        principalId: "agent-a",
        sessionKey: "session-a",
        consumer: "tool-a",
        purpose: "request-a",
        ttlMs: 1_000,
        maxUses: 4,
      }),
    ).toThrow(/use count/i);
  });
});
