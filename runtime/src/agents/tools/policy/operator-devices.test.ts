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
const stampOf = new Map<string, string>();
const jobMarkOf = new Map<string, string>();

vi.mock("../../../jobs/store/job-device-mark.js", () => ({
  readJobDeviceMarkForSession: (sessionKey: string) => {
    if (sessionKey === "agent:coord:subagent:job-unreadable") {
      throw new Error("orchestration store will not read");
    }
    return jobMarkOf.get(sessionKey);
  },
}));

vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("../../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string | null | undefined) =>
    sessionKey ? (rootOf.get(sessionKey) ?? sessionKey) : undefined,
}));

vi.mock("../../../sessions/operator-device-stamp.js", () => ({
  readOperatorDeviceStamp: (sessionKey: string) => {
    if (sessionKey === "agent:main:subagent:unreadable") {
      throw new Error("store will not read");
    }
    return stampOf.get(sessionKey);
  },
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
  stampOf.clear();
  jobMarkOf.clear();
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

describe("work passed on from a turn that may not reach them", () => {
  it("refuses a turn a team-chat message started, when the message's chain began in a denied turn", () => {
    // The local agent's own chat, the owner's verdict on the delivery: the chain decides.
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: "agent:coordinator:main",
        senderIsOwner: true,
        messageChannel: "webchat",
        teamChatChain: { id: "chain-1", hop: 2, deviceDenial: "hosted-chat" },
      }),
    ).toBe("passed-on");
  });

  it("refuses a helper whose chat was started by a denied turn, by the stamp on its session", () => {
    stampOf.set(HELPER, "channel-stranger");
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, spawnedBy: "agent:main:whatsapp:group:1" })).toBe(
      "passed-on",
    );
  });

  it("refuses a job's coordinator and workers when a denied turn created the job, whoever runs it now", () => {
    jobMarkOf.set("agent:coord:subagent:job-j1-r2", "channel-stranger");
    jobMarkOf.set("agent:worker:subagent:job-j1-r2-w1", "channel-stranger");
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: "agent:coord:subagent:job-j1-r2",
        spawnedBy: OWN_CHAT,
        senderIsOwner: true,
      }),
    ).toBe("passed-on");
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:worker:subagent:job-j1-r2-w1" })).toBe("passed-on");
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:coord:subagent:job-unreadable" })).toBe("passed-on");
  });

  it("refuses a helper whose stamp the store will not read", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:main:subagent:unreadable" })).toBe("passed-on");
  });

  it("does not read a stamp for an ordinary chat", () => {
    stampOf.set(OWN_CHAT, "hosted-chat");
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, senderIsOwner: true })).toBe(undefined);
  });
});

describe("phone callers", () => {
  it("refuses a caller who is not the operator, though the call arrives as webchat", () => {
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: OWN_CHAT,
        senderIsOwner: false,
        messageChannel: "webchat",
        telephonyTurn: true,
      }),
    ).toBe("phone-caller");
  });

  it("allows the operator calling from their own number", () => {
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: OWN_CHAT,
        senderIsOwner: true,
        messageChannel: "webchat",
        telephonyTurn: true,
      }),
    ).toBe(undefined);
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

  it("tells the operator how to use their computers from a channel or a phone", () => {
    expect(operatorDeviceRefusal("channel-stranger", "computer")).toContain(
      '"Add your number to this channel\'s owner list to use your computers from here."',
    );
    expect(operatorDeviceRefusal("phone-caller", "computer")).toContain(
      '"Call from your own number, the one this phone line has as the operator\'s, to use your computers from here."',
    );
    expect(operatorDeviceRefusal("hosted-chat", "computer")).not.toMatch(/may be the operator/);
  });

  it("is undefined for a turn that may proceed", () => {
    expect(resolveOperatorDeviceRefusal({ sessionKey: OWN_CHAT, senderIsOwner: true }, "computer")).toBeUndefined();
    expect(resolveOperatorDeviceRefusal({ sessionKey: HOSTED }, "browser")).toMatch(/somebody outside this instance/);
  });
});
