import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who may reach the operator's paired devices. The session facts are stubbed
 * at their one owner: which chats are hosted (`a2a/conversation/hosted-turn.ts`),
 * which chat a helper belongs to (`sessions/root-session-key.ts`), what an
 * agent may touch here (`agents/policy/local-resource-principal.ts`) and the
 * origin a session's row records (`sessions/session-origin.ts`). Where a turn
 * came from is its origin (`sessions/message-origin.ts`), read from the run
 * that holds it (`agents/turn-origin.ts`).
 */

const hostedKeys = new Set<string>();
const rootOf = new Map<string, string>();
const principalOf = new Map<string, "local" | "sandboxed" | "none">();
const sessionOriginOf = new Map<string, string>();

vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("../../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string | null | undefined) =>
    sessionKey ? (rootOf.get(sessionKey) ?? sessionKey) : undefined,
}));

vi.mock("../../../sessions/session-origin.js", async (importOriginal) => {
  const readSessionOrigin = (sessionKey: string) => {
    if (sessionKey === "agent:main:subagent:unreadable") {
      throw new Error("store will not read");
    }
    return sessionOriginOf.get(sessionKey);
  };
  // The session question reads a session's record through `readSessionNoticeOrigin` (`noticeOriginFor`).
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    readSessionOrigin,
    readSessionNoticeOrigin: readSessionOrigin,
  };
});

vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    (agentId && principalOf.get(agentId)) || "local",
}));

const {
  operatorDeviceRefusal,
  resolveOperatorDeviceDenial,
  resolveOperatorDeviceRefusal,
  withOperatorDeviceCheckAtCall,
} = await import("./operator-devices.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../turn-origin.js");

const HOSTED = "agent:main:a2a:0123456789abcdef";
const OWN_CHAT = "agent:main:main";
const HELPER = "agent:worker:subagent:helper-1";

const OPERATOR = { origin: "operator" as const, passedOn: false };

beforeEach(() => {
  hostedKeys.clear();
  rootOf.clear();
  principalOf.clear();
  sessionOriginOf.clear();
  hostedKeys.add(HOSTED);
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("chats and agents that may never reach them", () => {
  it("refuses every turn in a chat hosted for another instance, the owner's own included", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HOSTED, origin: OPERATOR })).toBe("hosted-chat");
  });

  it("refuses a helper started from a hosted chat, by its parent or by its lineage", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, spawnedBy: HOSTED, origin: OPERATOR })).toBe(
      "hosted-chat",
    );
    rootOf.set(HELPER, HOSTED);
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, origin: OPERATOR })).toBe("hosted-chat");
  });

  it("refuses a sandboxed agent, and an agent with no principal here", () => {
    principalOf.set("jailbot", "sandboxed");
    principalOf.set("peer-agent", "none");
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:jailbot:main", origin: OPERATOR })).toBe("not-local-agent");
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:x:main", agentId: "peer-agent", origin: OPERATOR })).toBe(
      "not-local-agent",
    );
  });
});

describe("a turn, by its origin", () => {
  it("reads the origin the turn's run holds", () => {
    holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: false });
    holdRunTurnOrigin("run-operator", { origin: "operator", passedOn: false });

    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:main:whatsapp:group:1", runId: "run-contact" })).toBe(
      "channel-stranger",
    );
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, runId: "run-operator" })).toBeUndefined();
  });

  it("refuses a phone caller who is not the operator", () => {
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: OWN_CHAT,
        origin: { origin: "contact", passedOn: false },
        telephonyTurn: true,
      }),
    ).toBe("phone-caller");
  });

  it("refuses work an outside turn passed on, however many sessions it crossed", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, origin: { origin: "contact", passedOn: true } })).toBe(
      "passed-on",
    );
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, origin: { origin: "remote", passedOn: true } })).toBe(
      "passed-on",
    );
  });

  it("refuses a turn that carries no origin, and a run it cannot find", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, origin: { passedOn: true } })).toBe("passed-on");
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, runId: "run-nobody-holds" })).toBe("passed-on");
  });

  it("refuses another instance's turn", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, origin: { origin: "remote", passedOn: false } })).toBe(
      "hosted-chat",
    );
  });

  // One predicate (Bram's ruling 2 on #208): a hook, a scheduled job with no inside maker and an API client no longer
  // reach the devices on any surface. Before, they did everywhere but the inside rule's own doors.
  it("allows the operator's turns and the helpers they start, and refuses this instance's hooks, jobs and API clients", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, origin: OPERATOR })).toBeUndefined();
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER, origin: { origin: "operator", passedOn: true } })).toBe(
      undefined,
    );
    for (const origin of ["hook", "cron", "api"] as const) {
      expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT, origin: { origin, passedOn: false } })).toBe(
        "outside-entry",
      );
    }
  });
});

// The #208 second look, item 18: a coding harness's own session reaches no computer and starts no harness, and is told
// so in those words; it may still ask the operator for its own access (the mcp_servers card for a Vault key), and
// message another harness (Frank, 25 Nov 2026, 09:48: "workers can message each other ANYWHERE").
describe("a coding harness's own session", () => {
  const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

  it("is refused the devices and the cards as a harness session, not as a sandboxed one", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: OPERATOR })).toBe("harness-session");
    expect(resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: OPERATOR, turnAct: true })).toBe(
      "harness-session",
    );
  });

  it("may ask for its own access from an inside turn, and only from one", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: OPERATOR, harnessOwnAsk: true })).toBeUndefined();
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: HARNESS,
        origin: { origin: "contact", passedOn: true },
        harnessOwnAsk: true,
      }),
    ).toBeDefined();
    expect(
      resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: { passedOn: true }, harnessOwnAsk: true }),
    ).toBeDefined();
    // The flag lifts only the harness-session refusal: another session asking with it is judged as before.
    expect(resolveOperatorDeviceDenial({ sessionKey: HOSTED, origin: OPERATOR, harnessOwnAsk: true })).toBe(
      "hosted-chat",
    );
  });

  it("may message another harness from an inside turn, and only from one", () => {
    expect(
      resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: OPERATOR, turnAct: true, harnessMessage: true }),
    ).toBeUndefined();
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: HARNESS,
        origin: { origin: "contact", passedOn: true },
        turnAct: true,
        harnessMessage: true,
      }),
    ).toBeDefined();
    expect(
      resolveOperatorDeviceDenial({
        sessionKey: HARNESS,
        origin: { passedOn: true },
        turnAct: true,
        harnessMessage: true,
      }),
    ).toBeDefined();
    expect(resolveOperatorDeviceDenial({ sessionKey: HOSTED, origin: OPERATOR, harnessMessage: true })).toBe(
      "hosted-chat",
    );
  });
});

describe("a session with no turn named", () => {
  it("is answered from the origin its row records", () => {
    sessionOriginOf.set(HELPER, "contact");
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER })).toBe("passed-on");
    sessionOriginOf.set(HELPER, "operator");
    expect(resolveOperatorDeviceDenial({ sessionKey: HELPER })).toBeUndefined();
  });

  // Trust, 24 Nov 08:18 (T-inside-rule): nothing defaults to the operator, a chat's door included.
  it("is outside for a chat whose row records no origin, whatever its door", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: OWN_CHAT })).toBe("passed-on");
  });

  it("refuses when the row will not read", () => {
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:main:subagent:unreadable" })).toBe("passed-on");
  });

  it("leaves a tool set built for no session and no run as it was: there is no turn to judge", () => {
    expect(resolveOperatorDeviceDenial({})).toBeUndefined();
    expect(resolveOperatorDeviceDenial({ runId: "run-nobody-holds" })).toBe("passed-on");
  });
});

describe("a device tool asked again on every call", () => {
  const deviceTool = () => {
    const execute = vi.fn(async () => ({ content: [], details: { ran: true } }));
    return { tool: { name: "nodes", label: "nodes", description: "", parameters: {}, execute } as never, execute };
  };

  it("runs for a turn that may reach the devices, and refuses one that may not before anything runs", async () => {
    holdRunTurnOrigin("run-operator-call", { origin: "operator", passedOn: false });
    holdRunTurnOrigin("run-contact-call", { origin: "contact", passedOn: false });

    const allowed = deviceTool();
    await withOperatorDeviceCheckAtCall({ sessionKey: OWN_CHAT, runId: "run-operator-call" }, allowed.tool).execute(
      "call-1",
      {},
    );
    expect(allowed.execute).toHaveBeenCalledOnce();

    const refused = deviceTool();
    await expect(
      withOperatorDeviceCheckAtCall({ sessionKey: OWN_CHAT, runId: "run-contact-call" }, refused.tool).execute(
        "call-2",
        {},
      ),
    ).rejects.toThrow(/somebody on a channel who is not the operator/);
    expect(refused.execute).not.toHaveBeenCalled();
  });

  it("refuses a call once the run it was built for has ended", async () => {
    const release = holdRunTurnOrigin("run-ended-call", { origin: "operator", passedOn: false });
    const wrapped = deviceTool();
    const tool = withOperatorDeviceCheckAtCall({ sessionKey: OWN_CHAT, runId: "run-ended-call" }, wrapped.tool);
    release();

    await expect(tool.execute("call-3", {})).rejects.toThrow(/passed on from a turn/);
    expect(wrapped.execute).not.toHaveBeenCalled();
  });

  it("refuses a call that names neither a session nor a run", async () => {
    const wrapped = deviceTool();
    await expect(withOperatorDeviceCheckAtCall({}, wrapped.tool).execute("call-4", {})).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(wrapped.execute).not.toHaveBeenCalled();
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

  it("tells the operator how to use their computers from a channel, and that a phone call never reaches them", () => {
    expect(operatorDeviceRefusal("channel-stranger", "computer")).toContain(
      '"Add your number to this channel\'s owner list to use your computers from here."',
    );
    // Frank, 24 Nov 08:47: caller ID can be spoofed, so a call from the operator's own number is outside too.
    const phone = operatorDeviceRefusal("phone-caller", "computer");
    expect(phone).toContain("a phone call never reaches the operator's computers or coding harnesses");
    expect(phone).not.toContain("Call from your own number");
    expect(operatorDeviceRefusal("hosted-chat", "computer")).not.toMatch(/may be the operator/);
  });

  it("is undefined for a turn that may proceed", () => {
    expect(resolveOperatorDeviceRefusal({ sessionKey: OWN_CHAT, origin: OPERATOR }, "computer")).toBeUndefined();
    expect(resolveOperatorDeviceRefusal({ sessionKey: HOSTED }, "browser")).toMatch(/somebody outside this instance/);
  });
});
