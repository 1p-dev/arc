import { afterEach, describe, expect, it } from "vitest";
import {
  clearVirtualAccountAdaptersForTests,
  getVirtualAccountAdapter,
  isVirtualAccountProfileId,
  listVirtualAccountAdapters,
  parseVirtualAccountProfileId,
  redactVirtualAccountDisplay,
  registerVirtualAccountAdapter,
  unregisterVirtualAccountAdapter,
  virtualAccountProfileId,
  type VirtualAccountAdapter,
} from "./virtual-account-adapter.js";

function makeStubAdapter(id: string): VirtualAccountAdapter {
  return {
    id,
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: id, displayName: id, windows: [] }),
    classifyError: (conn) => ({
      kind: "upstream_error",
      retryable: false,
      reason: "stub",
      trace: { connectionProfileId: conn.connectionProfileId },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

describe("virtual-account-adapter registry and helpers", () => {
  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
  });

  it("registers, looks up case-insensitively, lists, and unregisters adapters", () => {
    const adapter = makeStubAdapter("CLIProxy");
    registerVirtualAccountAdapter(adapter);

    expect(getVirtualAccountAdapter("cliproxy")).toBe(adapter);
    expect(getVirtualAccountAdapter("  CLIPROXY ")).toBe(adapter);
    expect(listVirtualAccountAdapters()).toEqual([adapter]);

    const replacement = makeStubAdapter("cliproxy");
    registerVirtualAccountAdapter(replacement);
    expect(getVirtualAccountAdapter("cliproxy")).toBe(replacement);
    expect(listVirtualAccountAdapters()).toHaveLength(1);

    expect(unregisterVirtualAccountAdapter("cliproxy")).toBe(true);
    expect(unregisterVirtualAccountAdapter("cliproxy")).toBe(false);
    expect(getVirtualAccountAdapter("cliproxy")).toBeUndefined();
  });

  it("rejects empty adapter ids", () => {
    expect(() => registerVirtualAccountAdapter(makeStubAdapter("   "))).toThrow(/non-empty/);
  });

  it("formats and parses canonical :via: profile ids", () => {
    const id = virtualAccountProfileId("Google-Antigravity", "CLIProxy", "a8");
    expect(id).toBe("google-antigravity:via:cliproxy:a8");
    expect(isVirtualAccountProfileId(id)).toBe(true);
    expect(parseVirtualAccountProfileId(id)).toEqual({
      provider: "google-antigravity",
      adapter: "cliproxy",
      prefix: "a8",
    });

    expect(isVirtualAccountProfileId("anthropic:default")).toBe(false);
    expect(isVirtualAccountProfileId("google-antigravity:node-123")).toBe(false);
    expect(parseVirtualAccountProfileId("anthropic:via:cliproxy:")).toBeUndefined();
  });

  it("redacts operator PII from VirtualAccountDisplay at non-operator boundaries", () => {
    const display = {
      email: "owner@example.com",
      plan: "max",
      orgName: "Acme Corp",
      accountId: "acct_123",
      status: "active" as const,
    };

    expect(redactVirtualAccountDisplay(display, { operatorScoped: false })).toEqual({
      plan: "max",
      status: "active",
    });
    expect(redactVirtualAccountDisplay(display)).toEqual({
      plan: "max",
      status: "active",
    });
    expect(redactVirtualAccountDisplay(display, { operatorScoped: true })).toEqual(display);
    expect(redactVirtualAccountDisplay({ email: "only@example.com" })).toBeUndefined();
  });
});
