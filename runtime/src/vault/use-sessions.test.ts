import { describe, expect, it } from "vitest";
import { VaultUseSessionStore } from "./use-sessions.js";

const binding = {
  principalId: "agent-1",
  sessionKey: "agent:agent-1:main",
  agentId: "agent-1",
  projectId: "project-1",
  runtimeIdentity: "uid:22001",
  consumer: "easy-use",
  purpose: "call the billing API",
};

describe("VaultUseSessionStore", () => {
  it("keeps a session reusable until release or timeout", () => {
    let now = 1_000;
    const store = new VaultUseSessionStore({ now: () => now });
    const opened = store.open({
      ...binding,
      bindingId: "binding-1",
      itemId: "item-1",
      itemVersion: 3,
      policyEpoch: 4,
      bindingRevision: 2,
      absoluteTimeoutMs: 10_000,
      idleTimeoutMs: 2_000,
    });

    now = 2_000;
    const first = store.authorize(opened.capability, binding);
    now = 3_000;
    const second = store.authorize(opened.capability, binding);

    expect(first.id).toBe(opened.session.id);
    expect(second.lastUsedAt).toBe(3_000);
    expect(second.idleExpiresAt).toBe(5_000);
    expect(store.list()).toEqual([second]);

    expect(store.release(opened.session.id, binding)).toBe(true);
    expect(() => store.authorize(opened.capability, binding)).toThrow("invalid");
  });

  it("binds the capability to the exact principal, project, consumer and purpose", () => {
    const store = new VaultUseSessionStore({ now: () => 1_000 });
    const opened = store.open({
      ...binding,
      bindingId: "binding-1",
      itemId: "item-1",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      absoluteTimeoutMs: 10_000,
      idleTimeoutMs: 2_000,
    });

    for (const mismatch of [
      { ...binding, principalId: "agent-2" },
      { ...binding, sessionKey: "agent:agent-1:other" },
      { ...binding, projectId: "project-2" },
      { ...binding, runtimeIdentity: "uid:22002" },
      { ...binding, consumer: "other-client" },
      { ...binding, purpose: "other purpose" },
    ]) {
      expect(() => store.authorize(opened.capability, mismatch)).toThrow("binding");
    }

    expect(store.authorize(opened.capability, binding).id).toBe(opened.session.id);
  });

  it("enforces both idle and absolute expiry", () => {
    let now = 1_000;
    const idleStore = new VaultUseSessionStore({ now: () => now });
    const idle = idleStore.open({
      ...binding,
      bindingId: "binding-1",
      itemId: "item-1",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      absoluteTimeoutMs: 10_000,
      idleTimeoutMs: 2_000,
    });
    now = 3_000;
    expect(() => idleStore.authorize(idle.capability, binding)).toThrow("expired");

    now = 1_000;
    const absoluteStore = new VaultUseSessionStore({ now: () => now });
    const absolute = absoluteStore.open({
      ...binding,
      bindingId: "binding-1",
      itemId: "item-1",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      absoluteTimeoutMs: 3_000,
      idleTimeoutMs: 2_000,
    });
    now = 2_500;
    absoluteStore.authorize(absolute.capability, binding);
    now = 4_000;
    expect(() => absoluteStore.authorize(absolute.capability, binding)).toThrow("expired");
  });

  it("invalidates sessions by item or binding without exposing capabilities", () => {
    const store = new VaultUseSessionStore({ now: () => 1_000 });
    const first = store.open({
      ...binding,
      bindingId: "binding-1",
      itemId: "item-1",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      absoluteTimeoutMs: 10_000,
      idleTimeoutMs: 2_000,
    });
    const second = store.open({
      ...binding,
      bindingId: "binding-2",
      itemId: "item-2",
      itemVersion: 1,
      policyEpoch: 1,
      bindingRevision: 1,
      absoluteTimeoutMs: 10_000,
      idleTimeoutMs: 2_000,
    });

    expect(JSON.stringify(store.list())).not.toContain("vault-session:");
    expect(store.invalidateItem("item-1")).toBe(1);
    expect(() => store.authorize(first.capability, binding)).toThrow("invalid");
    expect(store.invalidateBinding("binding-2")).toBe(1);
    expect(() => store.authorize(second.capability, binding)).toThrow("invalid");
  });
});
