import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who may reach the operator's paired devices, against the facts the decider
 * reads. The store behind each fact is stubbed at its one owner: which chats
 * are hosted (`a2a/conversation/hosted-turn.ts`), which chat a helper belongs
 * to (`sessions/root-session-key.ts`) and what an agent may touch here
 * (`agents/policy/local-resource-principal.ts`).
 */

const hostedKeys = new Set<string>();
const rootOf = new Map<string, string>();
const principalOf = new Map<string, "local" | "sandboxed" | "none">();

vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("../../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string | null | undefined) =>
    sessionKey ? (rootOf.get(sessionKey) ?? sessionKey) : undefined,
}));

vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    (agentId && principalOf.get(agentId)) || "local",
}));

const { operatorDeviceRefusal, resolveOperatorDeviceDenial, resolveOperatorDeviceRefusal } =
  await import("./operator-devices.js");

const HOSTED = "agent:main:a2a:0123456789abcdef";
const OWN_CHAT = "agent:main:main";
const HELPER = "agent:worker:subagent:helper-1";

beforeEach(() => {
  hostedKeys.clear();
  rootOf.clear();
  principalOf.clear();
  hostedKeys.add(HOSTED);
});

describe("turns that may not reach the operator's paired devices", () => {
  it("refuses every turn in a chat hosted for another instance, the owner's own included", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HOSTED, messageChannel: "webchat" })).toBe("hosted-chat");
    expect(resolveOperatorDeviceDenial({ sessionKey: HOSTED, senderIsOwner: true, messageChannel: "webchat" })).toBe(
      "hosted-chat",
    );
  });

  it("refuses a helper started from a hosted chat, by its parent or by its lineage", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, spawnedBy: HOSTED })).toBe("hosted-chat");
    rootOf.set(HELPER, HOSTED);
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, senderIsOwner: true })).toBe("hosted-chat");
  });

  it("refuses a sandboxed agent, and an agent with no principal here", () => {
    principalOf.set("jailbot", "sandboxed");
    principalOf.set("peer-agent", "none");
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:jailbot:main", senderIsOwner: true })).toBe(
      "not-local-agent",
    );
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:x:main", agentId: "peer-agent" })).toBe("not-local-agent");
  });

  it("refuses a channel sender the channel's owner check did not match", () => {
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: "agent:main:whatsapp:group:123",
        senderIsOwner: false,
        messageChannel: "whatsapp",
      }),
    ).toBe("channel-stranger");
    // No verdict at all is not a pass.
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:main:telegram:dm:9", messageChannel: "telegram" })).toBe(
      "channel-stranger",
    );
  });
});

describe("turns that are the operator's", () => {
  it("allows the operator's own chat and their own channel account", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, senderIsOwner: true, messageChannel: "webchat" })).toBe(
      undefined,
    );
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: "agent:main:whatsapp:dm:1",
        senderIsOwner: true,
        messageChannel: "whatsapp",
      }),
    ).toBe(undefined);
  });

  it("allows a helper of the operator's own chat, whose owner flag is always false", () => {
    rootOf.set(HELPER, OWN_CHAT);
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: HELPER,
        spawnedBy: OWN_CHAT,
        senderIsOwner: false,
        messageChannel: "whatsapp",
      }),
    ).toBe(undefined);
  });

  it("allows an internal re-entry into an operator chat that carries no owner verdict", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, messageChannel: "webchat" })).toBe(undefined);
  });
});

describe("the refusal", () => {
  it("names the device, says nothing ran and gives the way on", () => {
    const text = operatorDeviceRefusal("hosted-chat", "computer");
    expect(text).toMatch(/^Refused: the operator's paired computer is out of reach here/);
    expect(text).toContain("Nothing was run on it.");
    expect(text).toContain("Only the operator's own chats");
    expect(operatorDeviceRefusal("channel-stranger", "browser")).toMatch(/the operator's own browser/);
  });

  it("is undefined for a turn that may proceed", () => {
    expect(resolveOperatorDeviceRefusal({ sessionKey: OWN_CHAT, senderIsOwner: true }, "computer")).toBeUndefined();
    expect(resolveOperatorDeviceRefusal({ sessionKey: HOSTED }, "browser")).toMatch(/somebody outside this instance/);
  });
});
