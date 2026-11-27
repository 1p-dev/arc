import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputProvenance } from "../sessions/input-provenance.js";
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
const sessionOriginOf = new Map<string, string>();
const jobOriginOf = new Map<string, string>();

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: (sessionKey: string) => jobOriginOf.get(sessionKey),
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));
const listNodes = vi.fn(async () => [] as unknown[]);

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSessionOrigin: (sessionKey: string) => sessionOriginOf.get(sessionKey),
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
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("./turn-origin.js");

const HOSTED = "agent:main:a2a:0123456789abcdef";
const OWN_CHAT = "agent:main:main";
const REFUSED_COMPUTER = /^Refused: the operator's paired computer is out of reach here/;
const REFUSED_BROWSER = /^Refused: the operator's own browser is out of reach here/;

type Turn = NonNullable<Parameters<typeof createPlayerOneCodingTools>[0]> & { provenance?: InputProvenance };

let runs = 0;

/** The tools a run builds, with the origin it holds read from the turn's facts as `runEmbeddedPiAgent` reads it. */
function toolsOf(turn: Turn) {
  const { provenance, ...options } = turn;
  const runId = `run-devices-${(runs += 1)}`;
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey: options.sessionKey,
      inputProvenance: provenance,
      senderIsOwner: options.senderIsOwner,
      ownerAuthoritySource: options.ownerAuthoritySource,
      telephonyTurn: options.telephonyTurn,
      messageProvider: options.messageProvider,
    }),
  );
  return createPlayerOneCodingTools({ ...options, runId });
}

function toolNamed(turn: Turn, ...names: string[]) {
  const tool = toolsOf(turn).find((candidate) => names.includes(candidate.name));
  if (!tool) {
    throw new Error(`no ${names.join("/")} tool in this turn`);
  }
  return tool;
}

function toolNames(turn: Turn): string[] {
  return toolsOf(turn).map((tool) => tool.name);
}

afterEach(() => {
  resetRunTurnOriginsForTest();
});

beforeEach(() => {
  hostedKeys.clear();
  sessionOriginOf.clear();
  jobOriginOf.clear();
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
    // The real caller: the operator's dashboard turn, whose owner verdict names its arm, as production gives it
    // (`session-owner-authority.ts:216`, source "connection", carried by `get-reply-run.ts:527`).
    const exec = toolNamed(
      { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true, ownerAuthoritySource: "connection" },
      "exec",
    );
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
    // As production gives the dashboard's turn: the owner verdict with its arm (`session-owner-authority.ts:216`). An
    // owner flag with no source resolves as an API client's turn, which the inside rule refuses (#208).
    const names = toolNames({
      sessionKey: OWN_CHAT,
      messageProvider: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });
    expect(names.some((name) => name === "nodes" || name === "oc_nodes")).toBe(true);
  });

  it("keeps the nodes tool stable across a teammate turn and an operator turn in the same session, refusing calls on the denied turn", async () => {
    const TEAMMATE_CHAT = "agent:main:subagent:a2a-cache-stable-nodes";
    const teammateTurn: Turn = {
      sessionKey: TEAMMATE_CHAT,
      messageProvider: "internal",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      provenance: { kind: "inter_session", sourceSessionKey: OWN_CHAT, sourceTool: "teammate" },
    };
    const operatorTurn: Turn = {
      sessionKey: TEAMMATE_CHAT,
      messageProvider: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    };

    expect(toolNames(teammateTurn)).toEqual(toolNames(operatorTurn));
    const deniedNodes = toolNamed(teammateTurn, "nodes", "oc_nodes");
    await expect(deniedNodes.execute("teammate-nodes-status", { action: "status" })).rejects.toThrow(
      /passed on from a turn/,
    );
    await expect(
      deniedNodes.execute("teammate-nodes-run", { action: "run", node: "pc", command: ["ls"] }),
    ).rejects.toThrow(/passed on from a turn/);
    expect(listNodes).not.toHaveBeenCalled();

    const allowedNodes = toolNamed(operatorTurn, "nodes", "oc_nodes");
    await expect(
      allowedNodes.execute("operator-nodes-run", { action: "run", node: "pc", command: ["ls"] }),
    ).rejects.toThrow(/no nodes available/i);
    expect(listNodes).toHaveBeenCalled();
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
    // The operator's dashboard turn, with the owner verdict's arm as production gives it (`get-reply-run.ts:527`).
    const browser = toolNamed(
      { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true, ownerAuthoritySource: "connection" },
      "browser",
      "oc_browser",
    );
    await expect(browser.execute("own-browser", { action: "tabs", node: "Brave on Windows" })).rejects.toThrow(
      /unknown node: Brave on Windows/,
    );
    expect(listNodes).toHaveBeenCalled();
  });
});

describe("route: a phone caller who is not the operator", () => {
  it("is refused on a line bound to the operator's own chat, though the call arrives as webchat", async () => {
    const turn: Turn = { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: false, telephonyTurn: true };
    const exec = toolNamed(turn, "exec");
    // A phone call never reaches the computer (item 26); the refusal says so.
    await expect(exec.execute("caller-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /a phone call never reaches the operator's computers/,
    );
    expect(listNodes).not.toHaveBeenCalled();
    const names = toolNames(turn);
    expect(names).not.toContain("oc_nodes");
    expect(names).not.toContain("nodes");
  });

  // Frank, 24 Nov 08:47 (item 26): caller ID can be spoofed, so a call from the operator's own number is outside for
  // the paired computer. It keeps owner authority for owner-only tools (`voice/telephony/operator-call-outside.test.ts`).
  it("is refused when the operator calls from their own number too", async () => {
    // The agent method resolves the caller's owner authority for a call, as for any turn.
    const exec = toolNamed(
      {
        sessionKey: OWN_CHAT,
        messageProvider: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        telephonyTurn: true,
      },
      "exec",
    );
    await expect(exec.execute("operator-call-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /a phone call never reaches the operator's computers/,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });
});

describe("route: a helper started by a channel stranger's turn", () => {
  const HELPER = "agent:main:subagent:a2a-thread-1";

  it("is refused by the origin its first message carries", async () => {
    const turn: Turn = {
      sessionKey: HELPER,
      spawnedBy: "agent:main:whatsapp:group:123",
      messageProvider: "webchat",
      provenance: { kind: "inter_session", sourceTool: "sessions_spawn", origin: "contact" },
    };
    const exec = toolNamed(turn, "exec");
    await expect(exec.execute("stranger-helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(listNodes).not.toHaveBeenCalled();
    expect(toolNames(turn)).not.toContain("oc_nodes");
  });

  it("is refused on its later turns by the origin its chat was started with, whoever's message starts them", async () => {
    sessionOriginOf.set(HELPER, "contact");
    const turn: Turn = {
      sessionKey: HELPER,
      spawnedBy: "agent:main:whatsapp:group:123",
      messageProvider: "webchat",
      provenance: { kind: "inter_session", sourceTool: "subagents", origin: "operator" },
    };
    const exec = toolNamed(turn, "exec");
    await expect(exec.execute("stranger-helper-later-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("is allowed for a helper the operator's own turn started", async () => {
    sessionOriginOf.set(HELPER, "operator");
    const exec = toolNamed(
      {
        sessionKey: HELPER,
        spawnedBy: OWN_CHAT,
        messageProvider: "webchat",
        provenance: { kind: "inter_session", sourceTool: "sessions_spawn", origin: "operator" },
      },
      "exec",
    );
    await expect(exec.execute("own-helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });

  it("is refused for a message from another session that carries no origin", async () => {
    const exec = toolNamed(
      { sessionKey: HELPER, spawnedBy: OWN_CHAT, messageProvider: "webchat", provenance: { kind: "inter_session" } },
      "exec",
    );
    await expect(exec.execute("unstamped-helper-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });
});

describe("route: a hosted chat relaying through a local agent by team chat", () => {
  const LOCAL_CHAT = "agent:coordinator:main";
  const relayed: Turn = {
    sessionKey: LOCAL_CHAT,
    messageProvider: "webchat",
    senderIsOwner: true,
    ownerAuthoritySource: "connection",
    provenance: { kind: "inter_session", sourceTool: "teammate", origin: "remote" },
  };

  it("refuses exec host=node, the nodes tool and the person's browser in the relayed turn", async () => {
    const exec = toolNamed(relayed, "exec");
    await expect(exec.execute("relay-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /passed on from a turn/,
    );
    // Keeping the nodes tool in the local chat's tool list preserves prompt-cache stability across turns;
    // every call on the relayed turn is still refused before touching any device.
    const nodes = toolNamed(relayed, "nodes", "oc_nodes");
    await expect(nodes.execute("relay-nodes-status", { action: "status" })).rejects.toThrow(/passed on from a turn/);
    await expect(nodes.execute("relay-nodes-run", { action: "run", node: "pc", command: ["ls"] })).rejects.toThrow(
      /passed on from a turn/,
    );
    const browser = toolNamed(relayed, "browser", "oc_browser");
    await expect(browser.execute("relay-browser", { action: "tabs", node: "Brave on Windows" })).rejects.toThrow(
      REFUSED_BROWSER,
    );
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("leaves the same agent's own turns alone when the chain began with the operator", async () => {
    const exec = toolNamed(
      { ...relayed, provenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" } },
      "exec",
    );
    await expect(exec.execute("own-chain-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });
});

describe("route: a job a denied turn created, run later by the coordinator's own turn", () => {
  const COORDINATOR = "agent:coordinator:subagent:job-j1-r2";
  const WORKER = "agent:worker:subagent:job-j1-r2-w1";

  it("refuses the coordinator and its workers, though the operator started this run", async () => {
    jobOriginOf.set(COORDINATOR, "remote");
    jobOriginOf.set(WORKER, "remote");
    for (const sessionKey of [COORDINATOR, WORKER]) {
      const turn: Turn = {
        sessionKey,
        spawnedBy: OWN_CHAT,
        messageProvider: "webchat",
        provenance: { kind: "inter_session", sourceTool: "sessions_spawn", origin: "operator" },
      };
      const exec = toolNamed(turn, "exec");
      await expect(exec.execute(`job-node-${sessionKey}`, { command: "echo hi", host: "node" })).rejects.toThrow(
        /passed on from a turn/,
      );
      expect(toolNames(turn)).not.toContain("oc_nodes");
    }
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("leaves the coordinator of a job the operator's turn created alone", async () => {
    jobOriginOf.set(COORDINATOR, "operator");
    const exec = toolNamed(
      {
        sessionKey: COORDINATOR,
        spawnedBy: OWN_CHAT,
        messageProvider: "webchat",
        provenance: { kind: "inter_session", sourceTool: "sessions_spawn", origin: "operator" },
      },
      "exec",
    );
    await expect(exec.execute("unmarked-job-node", { command: "echo hi", host: "node" })).rejects.toThrow(
      /the node registry is empty/,
    );
  });
});

/**
 * End to end, inside (T-inside-rule): the operator's own turn and an inside agent's turn still reach the paired
 * computer and the person's own browser through the real tool assembly, the same rule `insideTurnDrives` decides.
 * Each call passes the rule and meets the (empty) node registry: it is not refused.
 */
describe("inside turns still reach the paired computer and browser, end to end", () => {
  const INSIDE_AGENT = "agent:main:subagent:inside-helper";
  const turns: Array<[string, Turn]> = [
    [
      "the operator's own dashboard turn",
      { sessionKey: OWN_CHAT, messageProvider: "webchat", senderIsOwner: true, ownerAuthoritySource: "connection" },
    ],
    [
      "an inside agent's turn, woken by a teammate message the operator's turn stamped",
      {
        sessionKey: INSIDE_AGENT,
        messageProvider: "webchat",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: OWN_CHAT,
          sourceTool: "teammate",
          origin: "operator",
        } as InputProvenance,
      },
    ],
  ];

  /** The refusal text a call ended with, or "" when it was not refused (it failed further on, or ran). */
  async function refusalOf(run: Promise<unknown>): Promise<string> {
    try {
      await run;
      return "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return message.startsWith("Refused:") ? message : "";
    }
  }

  for (const [name, turn] of turns) {
    it(`${name}: exec host=node, nodes run and camera_snap, and the browser's snapshot, act and tabs`, async () => {
      // The helper started by the operator's turn, as its row records it.
      sessionOriginOf.set(INSIDE_AGENT, "operator");
      const exec = toolNamed(turn, "exec");
      expect(await refusalOf(exec.execute("in-exec", { command: "echo hi", host: "node" }))).toBe("");
      // `nodes` is an owner-only tool (`tools/policy/owner-only.ts`), offered only to a turn with owner authority, as on
      // main: a helper's teammate-woken turn is not offered it, which #208 does not change. Where it is offered (the
      // operator's own turn), its run and camera_snap still pass the inside rule.
      const nodes = toolsOf(turn).find((candidate) => ["nodes", "oc_nodes"].includes(candidate.name));
      if (turn.sessionKey === INSIDE_AGENT) {
        expect(nodes).toBeUndefined();
      } else {
        expect(nodes).toBeDefined();
        expect(await refusalOf(nodes!.execute("in-run", { action: "run", node: "pc", command: ["ls"] }))).toBe("");
        expect(await refusalOf(nodes!.execute("in-camera", { action: "camera_snap", node: "pc" }))).toBe("");
      }
      const browser = toolNamed(turn, "browser", "oc_browser");
      for (const action of ["snapshot", "act", "tabs"]) {
        expect(
          await refusalOf(
            browser.execute(`in-browser-${action}`, {
              action,
              node: "Brave on Windows",
              ...(action === "act" ? { request: { kind: "click", ref: "e1" } } : {}),
            }),
          ),
        ).toBe("");
      }
      expect(listNodes).toHaveBeenCalled();
    });
  }
});
