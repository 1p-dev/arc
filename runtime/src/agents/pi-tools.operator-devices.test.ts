import { beforeEach, describe, expect, it, vi } from "vitest";
import "./test-helpers/fast-coding-tools.js";

/**
 * Hosted and visitor turns cannot target the operator's paired devices, per
 * route, through the real tool assembly (`createPlayerOneCodingTools`): exec with
 * host=node, the nodes tool, and the browser tool aimed at a person's own
 * browser. Which chats are hosted is stubbed at its one owner
 * (`a2a/conversation/hosted-turn.ts`); the node registry is stubbed so a
 * request that got through is seen reaching it.
 */

const hostedKeys = new Set<string>();
const stampOf = new Map<string, string>();
const jobMarkOf = new Map<string, string>();

vi.mock("../jobs/store/job-device-mark.js", () => ({
  readJobDeviceMarkForSession: (sessionKey: string) => jobMarkOf.get(sessionKey),
}));
const listNodes = vi.fn(async () => [] as unknown[]);

vi.mock("../sessions/operator-device-stamp.js", () => ({
  readOperatorDeviceStamp: (sessionKey: string) => stampOf.get(sessionKey),
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && hostedKeys.has(sessionKey) ? { context: null } : null,
}));

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listNodes: (...args: unknown[]) => listNodes(...(args as [])),
}));

const { createPlayerOneCodingTools } = await import("./pi-tools.js");
const { __testing: browserToolTesting } = await import("./tools/browser-tool.js");

const HOSTED = "agent:main:a2a:0123456789abcdef";
const OWN_CHAT = "agent:main:main";
const REFUSED_COMPUTER = /^Refused: the operator's paired computer is out of reach here/;
const REFUSED_BROWSER = /^Refused: the operator's own browser is out of reach here/;

type Turn = Parameters<typeof createPlayerOneCodingTools>[0];

function toolNamed(turn: Turn, ...names: string[]) {
  const tool = createPlayerOneCodingTools(turn).find((candidate) => names.includes(candidate.name));
  if (!tool) {
    throw new Error(`no ${names.join("/")} tool in this turn`);
  }
  return tool;
}

function toolNames(turn: Turn): string[] {
  return createPlayerOneCodingTools(turn).map((tool) => tool.name);
}

beforeEach(() => {
  hostedKeys.clear();
  stampOf.clear();
  jobMarkOf.clear();
  hostedKeys.add(HOSTED);
  listNodes.mockClear();
  listNodes.mockResolvedValue([]);
  browserToolTesting.setDepsForTest({
    listNodes: listNodes as never,
    loadConfig: (() => ({})) as never,
    getSessionProjectId: (() => "project-1") as never,
    getProjectDefaultBrowserProfile: (() => null) as never,
    listProjectBrowserProfiles: (() => []) as never,
    isBrowserLoginActive: (() => false) as never,
    touchBrowserObserve: (() => {}) as never,
  });
});

describe("route: exec host=node", () => {
  it("is refused in a chat hosted for another instance, before any computer is looked up", async () => {
    const exec = toolNamed({ sessionKey: HOSTED, messageProvider: "webchat", senderIsOwner: false }, "exec");
    await expect(exec.execute("hosted-node", { command: "echo hi", host: "node" })).rejects.toThrow(REFUSED_COMPUTER);
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("is refused on the owner's own private turn in that chat as well", async () => {
    const exec = toolNamed({ sessionKey: HOSTED, messageProvider: "webchat", senderIsOwner: true }, "exec");
    await expect(exec.execute("hosted-owner-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /started by somebody outside this instance/,
    );
  });

  it("is refused for a helper started from a hosted chat", async () => {
    const exec = toolNamed(
      { sessionKey: "agent:main:subagent:helper-1", spawnedBy: HOSTED, messageProvider: "webchat" },
      "exec",
    );
    await expect(exec.execute("helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(REFUSED_COMPUTER);
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("is refused for a channel sender who is not the owner", async () => {
    const exec = toolNamed(
      { sessionKey: "agent:main:whatsapp:group:123", messageProvider: "whatsapp", senderIsOwner: false },
      "exec",
    );
    await expect(exec.execute("stranger-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /somebody on a channel who is not the operator/,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("still reaches the computer from the operator's own chat", async () => {
    const exec = toolNamed({ sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true }, "exec");
    await expect(exec.execute("own-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
    expect(listNodes).toHaveBeenCalled();
  });
});

describe("route: nodes tool", () => {
  it("is not given to a hosted chat, even on the owner's own turn there", () => {
    const names = toolNames({ sessionKey: HOSTED, messageProvider: "webchat", senderIsOwner: true });
    expect(names).not.toContain("nodes");
    expect(names).not.toContain("oc_nodes");
  });

  it("is still given to the operator's own chat", () => {
    const names = toolNames({ sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true });
    expect(names.some((name) => name === "nodes" || name === "oc_nodes")).toBe(true);
  });
});

describe("route: browser tool on a person's own browser", () => {
  it("refuses a named browser node in a hosted chat, before any browser is looked up", async () => {
    const browser = toolNamed(
      { sessionKey: HOSTED, messageProvider: "webchat", senderIsOwner: false },
      "browser",
      "oc_browser",
    );
    await expect(browser.execute("hosted-browser", { action: "tabs", node: "Brave on Windows" })).rejects.toThrow(
      REFUSED_BROWSER,
    );
    await expect(browser.execute("hosted-browser-2", { action: "tabs", target: "node" })).rejects.toThrow(
      REFUSED_BROWSER,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("still looks for the person's browser from the operator's own chat", async () => {
    const browser = toolNamed(
      { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true },
      "browser",
      "oc_browser",
    );
    await expect(browser.execute("own-browser", { action: "tabs", node: "Brave on Windows" })).rejects.toThrow(
      /No connected browser-capable nodes/,
    );
    expect(listNodes).toHaveBeenCalled();
  });
});

describe("route: a phone caller who is not the operator", () => {
  it("is refused on a line bound to the operator's own chat, though the call arrives as webchat", async () => {
    const turn: Turn = { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: false, telephonyTurn: true };
    const exec = toolNamed(turn, "exec");
    await expect(exec.execute("caller-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /somebody on the phone who is not the operator/,
    );
    expect(listNodes).not.toHaveBeenCalled();
    const names = toolNames(turn);
    expect(names).not.toContain("oc_nodes");
    expect(names).not.toContain("nodes");
  });

  it("still reaches the computer when the operator calls from their own number", async () => {
    const exec = toolNamed(
      { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true, telephonyTurn: true },
      "exec",
    );
    await expect(exec.execute("operator-call-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
    expect(listNodes).toHaveBeenCalled();
  });
});

describe("route: a helper started by a channel stranger's turn", () => {
  const HELPER = "agent:main:subagent:a2a-thread-1";

  it("is refused by the stamp its chat was created with", async () => {
    stampOf.set(HELPER, "channel-stranger");
    const turn: Turn = { sessionKey: HELPER, spawnedBy: "agent:main:whatsapp:group:123", messageProvider: "webchat" };
    const exec = toolNamed(turn, "exec");
    await expect(exec.execute("stranger-helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(listNodes).not.toHaveBeenCalled();
    expect(toolNames(turn)).not.toContain("oc_nodes");
  });

  it("is allowed for a helper the operator's own turn started", async () => {
    const exec = toolNamed({ sessionKey: HELPER, spawnedBy: OWN_CHAT, messageProvider: "webchat" }, "exec");
    await expect(exec.execute("own-helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });
});

describe("route: a hosted chat relaying through a local agent by team chat", () => {
  const LOCAL_CHAT = "agent:coordinator:main";
  const relayed: Turn = {
    sessionKey: LOCAL_CHAT,
    messageProvider: "webchat",
    senderIsOwner: true,
    teamChatChain: { id: "chain-1", hop: 2, deviceDenial: "hosted-chat" } as never,
  };

  it("refuses exec host=node, the nodes tool and the person's browser in the relayed turn", async () => {
    const exec = toolNamed(relayed, "exec");
    await expect(exec.execute("relay-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(toolNames(relayed)).not.toContain("oc_nodes");
    const browser = toolNamed(relayed, "browser", "oc_browser");
    await expect(browser.execute("relay-browser", { action: "tabs", node: "Brave on Windows" })).rejects.toThrow(
      REFUSED_BROWSER,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("leaves the same agent's own turns alone when the chain began with the operator", async () => {
    const exec = toolNamed({ ...relayed, teamChatChain: { id: "chain-2", hop: 1 } }, "exec");
    await expect(exec.execute("own-chain-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });
});

describe("route: a job a denied turn created, run later by the coordinator's own turn", () => {
  const COORDINATOR = "agent:coordinator:subagent:job-j1-r2";
  const WORKER = "agent:worker:subagent:job-j1-r2-w1";

  it("refuses the coordinator and its workers, though the operator started this run", async () => {
    jobMarkOf.set(COORDINATOR, "hosted-chat");
    jobMarkOf.set(WORKER, "hosted-chat");
    for (const sessionKey of [COORDINATOR, WORKER]) {
      const turn: Turn = { sessionKey, spawnedBy: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true };
      const exec = toolNamed(turn, "exec");
      await expect(exec.execute(`job-node-${sessionKey}`, { command: "echo hi", host: "node" })).rejects.toThrow(
        /passed on from a turn/,
      );
      expect(toolNames(turn)).not.toContain("oc_nodes");
    }
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("leaves an unmarked job's coordinator alone", async () => {
    const exec = toolNamed({ sessionKey: COORDINATOR, spawnedBy: OWN_CHAT, messageProvider: "webchat" }, "exec");
    await expect(exec.execute("unmarked-job-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });
});
